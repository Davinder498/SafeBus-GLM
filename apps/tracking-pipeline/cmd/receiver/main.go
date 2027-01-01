// Candidate driver HTTP ingress. The private Node writer independently
// validates Supabase sessions and GPS data and commits the existing SQL batch.
// No database, Auth or Centrifugo credential is mounted in this process.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxFixBytes = 4096
	maxPending  = 5000
	batchSize   = 100
	workers     = 4
	batchWait   = 50 * time.Millisecond
)

var bearerPattern = regexp.MustCompile("^Bearer [A-Za-z0-9._~-]+$")
var writerHostPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(:[0-9]{1,5})?$`)

type item struct {
	Bearer string          `json:"bearer"`
	Fix    json.RawMessage `json:"fix"`
}
type outcome struct {
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
}

var unavailable = outcome{503, json.RawMessage(`{"error":"temporarily_unavailable"}`)}
var unauthorized = outcome{401, json.RawMessage(`{"error":"unauthorized"}`)}
var invalid = outcome{400, json.RawMessage(`{"error":"invalid_request"}`)}

type job struct {
	item   item
	ctx    context.Context
	result chan outcome
}
type batchWriter interface {
	commit(context.Context, []item) ([]outcome, error)
}
type privateWriter struct {
	client *http.Client
	base   string
}

func (w privateWriter) commit(ctx context.Context, items []item) ([]outcome, error) {
	data, err := json.Marshal(items)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", w.base+"/internal/v1/gps-batch", bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := w.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New("private writer rejected batch")
	}
	d := json.NewDecoder(io.LimitReader(resp.Body, 1_300_001))
	var result []outcome
	if d.Decode(&result) != nil || d.Decode(new(any)) != io.EOF || len(result) != len(items) {
		return nil, errors.New("invalid writer response")
	}
	for _, r := range result {
		if !validOutcome(r) {
			return nil, errors.New("invalid commit outcome")
		}
	}
	return result, nil
}
func validOutcome(r outcome) bool {
	switch r.Status {
	case 200:
		var flags struct {
			Accepted     *bool `json:"accepted"`
			StopTracking *bool `json:"stopTracking"`
		}
		return json.Unmarshal(r.Body, &flags) == nil && flags.Accepted != nil && flags.StopTracking != nil
	case 400, 401, 403, 503:
		var failure struct {
			Error string `json:"error"`
		}
		return json.Unmarshal(r.Body, &failure) == nil && failure.Error != ""
	default:
		return false
	}
}

type receiver struct {
	jobs   chan job
	slots  chan struct{}
	writer batchWriter
	stop   context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func newReceiver(writer batchWriter) *receiver {
	stop, cancel := context.WithCancel(context.Background())
	r := &receiver{jobs: make(chan job, maxPending), slots: make(chan struct{}, maxPending), writer: writer, stop: stop, cancel: cancel}
	for i := 0; i < workers; i++ {
		r.wg.Add(1)
		go r.worker()
	}
	return r
}
func (r *receiver) close() { r.cancel(); r.wg.Wait() }
func (r *receiver) worker() {
	defer r.wg.Done()
	for {
		var first job
		select {
		case <-r.stop.Done():
			return
		case first = <-r.jobs:
		}
		batch := make([]job, 0, batchSize)
		batch = append(batch, first)
		timer := time.NewTimer(batchWait)
	collect:
		for len(batch) < batchSize {
			select {
			case <-r.stop.Done():
				timer.Stop()
				return
			case <-timer.C:
				break collect
			case j := <-r.jobs:
				batch = append(batch, j)
			}
		}
		timer.Stop()
		items := make([]item, 0, len(batch))
		active := make([]job, 0, len(batch))
		for _, j := range batch {
			if j.ctx.Err() == nil {
				items = append(items, j.item)
				active = append(active, j)
			}
		}
		if len(items) == 0 {
			continue
		}
		// A client's timeout does not cancel other fixes in the same DB transaction.
		// An ambiguous commit is a retryable failure; the driver already retains its
		// event ID and the DB remains responsible for idempotency.
		ctx, cancel := context.WithTimeout(r.stop, 5*time.Second)
		result, err := r.writer.commit(ctx, items)
		cancel()
		if err != nil || len(result) != len(items) {
			for _, j := range active {
				j.result <- unavailable
			}
			continue
		}
		for i, j := range active {
			if validOutcome(result[i]) {
				j.result <- result[i]
			} else {
				j.result <- unavailable
			}
		}
	}
}
func respond(w http.ResponseWriter, o outcome) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if o.Status == 503 {
		w.Header().Set("Retry-After", "1")
	}
	w.WriteHeader(o.Status)
	_, _ = w.Write(o.Body)
}
func (r *receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != "POST" || req.URL.Path != "/tracking/v2/location" || req.URL.RawQuery != "" {
		respond(w, outcome{404, json.RawMessage(`{"error":"not_found"}`)})
		return
	}
	media, _, err := mime.ParseMediaType(req.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		respond(w, invalid)
		return
	}
	auth := req.Header.Get("Authorization")
	if len(auth) > 8192 || !bearerPattern.MatchString(auth) {
		respond(w, unauthorized)
		return
	}
	select {
	case <-r.stop.Done():
		respond(w, unavailable)
		return
	default:
	}
	select {
	case r.slots <- struct{}{}:
		defer func() { <-r.slots }()
	default:
		respond(w, unavailable)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, req.Body, maxFixBytes))
	if err != nil || !json.Valid(body) || !strings.HasPrefix(strings.TrimSpace(string(body)), "{") {
		respond(w, invalid)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
	defer cancel()
	j := job{item: item{auth, body}, ctx: ctx, result: make(chan outcome, 1)}
	select {
	case r.jobs <- j:
	case <-ctx.Done():
		respond(w, unavailable)
		return
	case <-r.stop.Done():
		respond(w, unavailable)
		return
	}
	select {
	case o := <-j.result:
		respond(w, o)
	case <-ctx.Done():
		respond(w, unavailable)
	case <-r.stop.Done():
		respond(w, unavailable)
	}
}
func run() error {
	mode := os.Getenv("SAFEBUS_INGRESS_MODE")
	if mode != "isolated-pilot" && mode != "fly" {
		return errors.New("isolated pilot or fly mode required")
	}
	// Refuse credentials, including accidental deployment environment leakage.
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.Contains(name, "DATABASE") || strings.HasPrefix(name, "PG") ||
			strings.Contains(name, "SERVICE_ROLE") || strings.Contains(name, "SUPABASE_SECRET") ||
			name == "CREDENTIALS_DIRECTORY" {
			return errors.New("database credential forbidden")
		}
	}
	dialer := &net.Dialer{Timeout: time.Second}
	writerBase := "http://writer"
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "unix", "/run/safebus-ingress/writer.sock")
	}
	if endpoint := os.Getenv("SAFEBUS_WRITER_ENDPOINT"); endpoint != "" {
		parsed, err := url.Parse(endpoint)
		if err != nil || parsed.Scheme != "http" || parsed.User != nil ||
			parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" ||
			!writerHostPattern.MatchString(parsed.Host) {
			return errors.New("invalid writer endpoint")
		}
		writerBase = parsed.String()
		dial = dialer.DialContext
	}
	tr := &http.Transport{DialContext: dial, MaxConnsPerHost: workers, MaxIdleConnsPerHost: workers, IdleConnTimeout: 30 * time.Second}
	defer tr.CloseIdleConnections()
	r := newReceiver(privateWriter{&http.Client{Transport: tr, Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, writerBase})
	defer r.close()
	// No published port in the compose overlay; the reviewed public edge is off.
	srv := &http.Server{Addr: ":8088", Handler: r, ReadHeaderTimeout: time.Second, ReadTimeout: 5 * time.Second,
		WriteTimeout: 7 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	stop, done := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer done()
	go func() {
		<-stop.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	log.Print("private GPS ingress pilot ready")
	err := srv.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
func main() {
	if run() != nil {
		log.Print("GPS ingress pilot failed")
		os.Exit(1)
	}
}
