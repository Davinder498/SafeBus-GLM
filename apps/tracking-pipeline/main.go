// The candidate receives only gateway-authorized, committed shared snapshots.
// No database credential, client subscription, or public HTTP listener exists.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
)

const maxBody = 65536
const ttl = 120 * time.Second

var topicPattern = regexp.MustCompile("^safebus:bus:[a-f0-9]{64}$")
var channelPattern = regexp.MustCompile("^safebus-guardian-[a-f0-9]{64}-[a-f0-9]{32}$")
var idPattern = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
var revisionPattern = regexp.MustCompile("^[a-f0-9]{64}$")

type StopProgress struct {
	Order         int    `json:"order"`
	ServiceState  string `json:"serviceState"`
	EtaStatus     string `json:"etaStatus"`
	EtaMinMinutes *int   `json:"etaMinMinutes"`
}
type SharedProgress struct {
	Revision string         `json:"revision"`
	Position *float64       `json:"position"`
	Source   *string        `json:"source"`
	Stops    []StopProgress `json:"stops"`
}

func contains(s string, values ...string) bool {
	for _, v := range values {
		if v == s {
			return true
		}
	}
	return false
}
func validProgress(p *SharedProgress) bool {
	if p == nil {
		return true
	}
	if !revisionPattern.MatchString(p.Revision) || p.Stops == nil || len(p.Stops) > 512 ||
		(p.Position != nil && !inRange(p.Position, 0, float64(len(p.Stops)-1))) ||
		(p.Source != nil && !contains(*p.Source, "route_shape", "stop_sequence")) {
		return false
	}
	for _, s := range p.Stops {
		if s.Order < 0 || !contains(s.ServiceState, "passed", "at_stop", "next", "upcoming", "unavailable") ||
			!contains(s.EtaStatus, "available", "arriving_soon", "passed", "paused", "unavailable") ||
			(s.EtaMinMinutes != nil && *s.EtaMinMinutes < 0) {
			return false
		}
	}
	return true
}

type Snapshot struct {
	Topic         string          `json:"topic"`
	Channel       string          `json:"channel,omitempty"`
	Progress      *SharedProgress `json:"progress,omitempty"`
	Version       int64           `json:"version"`
	RecordedAt    *time.Time      `json:"recordedAt"`
	BusNumber     string          `json:"busNumber"`
	TripStatus    string          `json:"tripStatus"`
	LocationState string          `json:"locationState"`
	Latitude      *float64        `json:"latitude"`
	Longitude     *float64        `json:"longitude"`
	AccuracyM     *float64        `json:"accuracyM"`
}

func valid(s Snapshot, now time.Time) bool {
	if !topicPattern.MatchString(s.Topic) ||
		(s.Channel != "" && (!channelPattern.MatchString(s.Channel) || !strings.HasPrefix(s.Channel, "safebus-guardian-"+strings.TrimPrefix(s.Topic, "safebus:bus:")+"-"))) ||
		!validProgress(s.Progress) || (s.Progress != nil && (s.LocationState != "fresh" || s.TripStatus != "active")) || s.Version <= 0 || s.Version > 9007199254740991 ||
		s.BusNumber == "" || len(s.BusNumber) > 128 || !contains(s.TripStatus, "active", "paused", "inactive") {
		return false
	}
	if s.TripStatus == "inactive" {
		return s.LocationState == "inactive" && s.Latitude == nil && s.Longitude == nil && s.AccuracyM == nil && s.Progress == nil
	}
	switch s.LocationState {
	case "fresh":
		return s.RecordedAt != nil && !s.RecordedAt.After(now) && now.Sub(*s.RecordedAt) <= ttl &&
			inRange(s.Latitude, -90, 90) && inRange(s.Longitude, -180, 180) &&
			(s.AccuracyM == nil || inRange(s.AccuracyM, 0, 250))
	case "stale", "missing", "invalid":
		return s.Latitude == nil && s.Longitude == nil && s.AccuracyM == nil
	default:
		return false
	}
}
func inRange(v *float64, low, high float64) bool {
	return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= low && *v <= high
}

// Keep only the most recent snapshot, never a GPS history. A failed publish
// leaves pending=1 so the same snapshot may retry. Never resurrect a fresh
// coordinate at the same version after that version was marked nonfresh.
var stageScript = redis.NewScript(`
local v=redis.call('HGET',KEYS[1],'version')
if v then
  if tonumber(v)>tonumber(ARGV[1]) then return 0 end
  if v==ARGV[1] then
    local old=redis.call('HGET',KEYS[1],'payload')
    if old==ARGV[2] then
      if redis.call('HGET',KEYS[1],'pending')=='1' then return 1 end
      return 0
    end
    -- The only permitted equal-version state change is once from fresh
    -- to coordinate-free. In particular a differing fresh payload cannot
    -- replace the accepted coordinates for the same committed version.
    if redis.call('HGET',KEYS[1],'state')~='fresh' or ARGV[3]=='fresh' then return 0 end
  end
end
redis.call('HSET',KEYS[1],'version',ARGV[1],'payload',ARGV[2],'state',ARGV[3],'pending','1')
redis.call('EXPIRE',KEYS[1],ARGV[4])
return 1
`)
var completeScript = redis.NewScript(`
if redis.call('HGET',KEYS[1],'payload')==ARGV[1] then
  redis.call('HSET',KEYS[1],'pending','0')
  return 1
end
return 0
`)

type stateStore interface {
	stage(context.Context, Snapshot, []byte) (bool, error)
	complete(context.Context, Snapshot, []byte) error
}
type valkeyState struct{ client *redis.Client }

func cacheKey(s Snapshot) string {
	if s.Channel != "" {
		return "safebus:pipeline:pilot:" + s.Channel
	}
	return "safebus:pipeline:pilot:" + s.Topic
}
func channelFor(s Snapshot) string {
	if s.Channel != "" {
		return s.Channel
	}
	return "safebus-pilot-" + strings.TrimPrefix(s.Topic, "safebus:bus:")
}
func (v valkeyState) stage(ctx context.Context, s Snapshot, b []byte) (bool, error) {
	n, e := stageScript.Run(ctx, v.client, []string{cacheKey(s)}, s.Version, string(b), s.LocationState, int(ttl.Seconds())).Int()
	return n == 1, e
}
func (v valkeyState) complete(ctx context.Context, s Snapshot, b []byte) error {
	n, e := completeScript.Run(ctx, v.client, []string{cacheKey(s)}, string(b)).Int()
	if e != nil {
		return e
	}
	if n != 1 {
		return errors.New("snapshot superseded")
	}
	return nil
}

func (v valkeyState) register(ctx context.Context, topic, channel string, ttl time.Duration) error {
	return v.client.Set(ctx, genKey(topic), channel, ttl).Err()
}
func (v valkeyState) retire(ctx context.Context, topic string) error {
	return v.client.Del(ctx, genKey(topic)).Err()
}
func (v valkeyState) current(ctx context.Context, topic string) (string, error) {
	value, e := v.client.Get(ctx, genKey(topic)).Result()
	if e == redis.Nil {
		return "", nil
	}
	return value, e
}

type publisher interface {
	publish(context.Context, Snapshot, []byte) error
}
type centrifugo struct {
	endpoint, key string
	http          *http.Client
}

// Centrifugo's history-backed version check is performed at publication,
// unlike the earlier Valkey stage check which precedes the HTTP request.
// Reserve a second ordinal for a coordinate-free correction at the same
// database version: once stale, a same-version fresh snapshot cannot return.
// The validated signed version fits safely in uint64 after doubling.
func publicationVersion(s Snapshot) uint64 {
	version := uint64(s.Version) * 2
	if s.LocationState != "fresh" {
		version++
	}
	return version
}

func (c centrifugo) publish(ctx context.Context, s Snapshot, b []byte) error {
	sum := sha256.Sum256(b)
	// A guardian generation is supplied only by the private authorization gateway.
	payload, err := json.Marshal(struct {
		Channel        string          `json:"channel"`
		Data           json.RawMessage `json:"data"`
		IdempotencyKey string          `json:"idempotency_key"`
		Version        uint64          `json:"version"`
	}{channelFor(s), b, hex.EncodeToString(sum[:]), publicationVersion(s)})
	if err != nil {
		return err
	}
	return c.call(ctx, c.endpoint, payload)
}
func (c centrifugo) call(ctx context.Context, endpoint string, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-Key", c.key)
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var body struct {
		Result json.RawMessage `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&body) != nil ||
		len(body.Result) == 0 || bytes.Equal(body.Result, []byte("null")) || (len(body.Error) > 0 && !bytes.Equal(body.Error, []byte("null"))) {
		return errors.New("publication rejected")
	}
	return nil
}

func (c centrifugo) disconnect(ctx context.Context, user string) error {
	b, e := json.Marshal(map[string]any{"user": user, "disconnect": map[string]any{"code": 3501, "reason": "authorization_changed"}})
	if e != nil {
		return e
	}
	return c.call(ctx, strings.TrimSuffix(c.endpoint, "/publish")+"/disconnect", b)
}

type disconnector interface {
	disconnect(context.Context, string) error
}
type broker struct {
	state   stateStore
	out     publisher
	slots   chan struct{}
	stripes [256]sync.Mutex
	now     func() time.Time
	fly     bool
	reg     generationStore
}

// The generation registry lives beside the snapshot cache in Valkey. The
// private gateway registers a channel generation while an authorized audience
// exists and retires it on any membership or access change. Keys expire so a
// lost gateway can never leave a channel publishing indefinitely.
type generationStore interface {
	register(context.Context, string, string, time.Duration) error
	retire(context.Context, string) error
	current(context.Context, string) (string, error)
}

func genKey(topic string) string { return "safebus:plane:gen:" + topic }

func (b *broker) generations(ctx context.Context, topic string) (string, error) {
	if b.reg == nil {
		return "", nil
	}
	return b.reg.current(ctx, topic)
}

func (b *broker) serveGeneration(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if r.URL.Path == "/internal/v1/generation" {
		var body struct {
			Topic   string `json:"topic"`
			Channel string `json:"channel"`
			Seconds int    `json:"seconds"`
		}
		if d.Decode(&body) != nil || d.Decode(new(any)) != io.EOF ||
			!topicPattern.MatchString(body.Topic) || !channelPattern.MatchString(body.Channel) ||
			!strings.HasPrefix(body.Channel, "safebus-guardian-"+strings.TrimPrefix(body.Topic, "safebus:bus:")+"-") ||
			body.Seconds < 60 || body.Seconds > 900 {
			w.WriteHeader(400)
			return
		}
		if b.reg.register(r.Context(), body.Topic, body.Channel, time.Duration(body.Seconds)*time.Second) != nil {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
		return
	}
	var body struct {
		Topic string `json:"topic"`
	}
	if d.Decode(&body) != nil || d.Decode(new(any)) != io.EOF || !topicPattern.MatchString(body.Topic) {
		w.WriteHeader(400)
		return
	}
	if b.reg.retire(r.Context(), body.Topic) != nil {
		w.WriteHeader(503)
		return
	}
	w.WriteHeader(204)
}

func (b *broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if (r.URL.Path != "/internal/v1/snapshot" && r.URL.Path != "/internal/v1/disconnect" &&
		r.URL.Path != "/internal/v1/generation" && r.URL.Path != "/internal/v1/generation-retire") || r.URL.RawQuery != "" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(405)
		return
	}
	if r.Header.Get("Content-Type") != "application/json" {
		w.WriteHeader(415)
		return
	}
	// The generation registry is the control-plane bridge: only the private
	// gateway may name a live channel generation, and only on this private
	// listener. Publishes without a supplied channel resolve through it.
	if r.URL.Path == "/internal/v1/generation" || r.URL.Path == "/internal/v1/generation-retire" {
		if !b.fly {
			w.WriteHeader(404)
			return
		}
		b.serveGeneration(w, r)
		return
	}
	select {
	case b.slots <- struct{}{}:
		defer func() { <-b.slots }()
	default:
		w.WriteHeader(503)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if r.URL.Path == "/internal/v1/disconnect" {
		var body struct {
			User string `json:"user"`
		}
		if d.Decode(&body) != nil || d.Decode(new(any)) != io.EOF || !idPattern.MatchString(body.User) {
			w.WriteHeader(400)
			return
		}
		out, ok := b.out.(disconnector)
		if !ok || out.disconnect(r.Context(), body.User) != nil {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
		return
	}
	var s Snapshot
	if d.Decode(&s) != nil || d.Decode(new(any)) != io.EOF || !valid(s, b.now()) {
		w.WriteHeader(400)
		return
	}
	// A channel-less snapshot must resolve the current gateway-registered
	// generation. No live generation means no authorized audience: skip
	// silently and stay fail-closed rather than publish anywhere.
	if s.Channel == "" && b.fly {
		generation, e := b.generations(r.Context(), s.Topic)
		if e != nil {
			w.WriteHeader(503)
			return
		}
		if generation == "" {
			w.WriteHeader(204)
			return
		}
		s.Channel = generation
	}
	data, e := json.Marshal(s)
	if e != nil {
		w.WriteHeader(400)
		return
	}
	// Bound the number of waiters and serialize each stripe in this single-node
	// pilot. A scaled multi-writer deployment needs fencing, not just this lock.
	sum := sha256.Sum256([]byte(s.Topic))
	lock := &b.stripes[sum[0]]
	lock.Lock()
	defer lock.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 900*time.Millisecond)
	defer cancel()
	if ctx.Err() != nil {
		w.WriteHeader(503)
		return
	}
	// Validate again after waiting so queued fresh samples cannot become stale.
	if !valid(s, b.now()) {
		w.WriteHeader(400)
		return
	}
	pending, e := b.state.stage(ctx, s, data)
	if e != nil {
		w.WriteHeader(503)
		return
	}
	if pending {
		if b.out.publish(ctx, s, data) != nil || b.state.complete(ctx, s, data) != nil {
			w.WriteHeader(503)
			return
		}
	}
	w.WriteHeader(204)
}

type config struct {
	ValkeyAddress     string `json:"valkey_address"`
	CentrifugoAPIKey  string `json:"centrifugo_api_key"`
	CentrifugoAddress string `json:"centrifugo_address,omitempty"`
}

func run() error {
	// Explicit mode gate: the Dell pilot or the Fly tracking plane. No
	// production configuration or overrides outside these reviewed shapes.
	mode := os.Getenv("SAFEBUS_PIPELINE_MODE")
	if mode != "isolated-pilot" && mode != "fly" {
		return errors.New("pilot or fly mode required")
	}
	cfgData, e := os.ReadFile("/run/secrets/pipeline.json")
	if e != nil {
		return errors.New("configuration unavailable")
	}
	var cfg config
	if json.Unmarshal(cfgData, &cfg) != nil || len(cfg.CentrifugoAPIKey) < 32 {
		return errors.New("invalid configuration")
	}
	centrifugoAddress := cfg.CentrifugoAddress
	if centrifugoAddress == "" {
		centrifugoAddress = "http://centrifugo:8000/api/publish"
	}
	if !strings.HasPrefix(centrifugoAddress, "http://") || !strings.HasSuffix(centrifugoAddress, "/api/publish") {
		return errors.New("invalid publish address")
	}
	opt, e := redis.ParseURL(cfg.ValkeyAddress)
	if e != nil || (opt.Addr != "valkey:6379" && opt.Addr != "valkey.internal:6379") ||
		len(opt.Password) < 32 || opt.DB != 0 || opt.TLSConfig != nil {
		return errors.New("invalid private cache address")
	}
	opt.DialTimeout = 500 * time.Millisecond
	opt.ReadTimeout = 500 * time.Millisecond
	opt.WriteTimeout = 500 * time.Millisecond
	opt.MaxRetries = -1
	opt.PoolSize = 32
	vk := redis.NewClient(opt)
	defer vk.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	e = vk.Ping(ctx).Err()
	cancel()
	if e != nil {
		return errors.New("cache unavailable")
	}
	// Fly machines speak to each other over the encrypted private network, so
	// the broker listens on TCP there; the Dell pilot keeps its unix socket.
	var listener net.Listener
	if os.Getenv("SAFEBUS_BROKER_LISTEN") == "tcp" {
		if mode != "fly" {
			return errors.New("tcp listener requires fly mode")
		}
		listener, e = net.Listen("tcp", ":8080")
		if e != nil {
			return errors.New("private listener failed")
		}
	} else {
		sock := "/run/safebus-pipeline/gateway.sock"
		fi, e := os.Stat(filepath.Dir(sock))
		if e != nil || !fi.IsDir() || fi.Mode().Perm()&0007 != 0 {
			return errors.New("private socket directory required")
		}
		if _, e = os.Lstat(sock); !os.IsNotExist(e) {
			return errors.New("socket path occupied")
		}
		listener, e = net.Listen("unix", sock)
		if e != nil {
			return errors.New("private listener failed")
		}
		if os.Chmod(sock, 0660) != nil {
			return errors.New("socket permissions failed")
		}
	}
	defer listener.Close()
	h := &broker{state: valkeyState{vk}, fly: mode == "fly", reg: valkeyState{vk}, out: centrifugo{centrifugoAddress, cfg.CentrifugoAPIKey, &http.Client{
		Timeout: 800 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{MaxIdleConnsPerHost: 32, MaxConnsPerHost: 32},
	}}, slots: make(chan struct{}, 64), now: time.Now}
	server := &http.Server{Handler: h, ReadHeaderTimeout: time.Second, ReadTimeout: 2 * time.Second, WriteTimeout: 3 * time.Second,
		IdleTimeout: 10 * time.Second, MaxHeaderBytes: 4096}
	stop, done := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer done()
	go func() {
		<-stop.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	// Never expose request, response, coordinates or secrets in logs.
	log.Print("private tracking pilot ready")
	if e = server.Serve(listener); e != nil && !errors.Is(e, http.ErrServerClosed) {
		return errors.New("pilot listener failed")
	}
	return nil
}
func main() {
	if run() != nil {
		log.Print("tracking pipeline startup or runtime failed")
		os.Exit(1)
	}
}
