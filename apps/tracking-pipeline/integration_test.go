package main

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/redis/go-redis/v9"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Opt-in only with disposable local services. No hosted URL or production key
// is permitted. The normal unit test suite requires no infrastructure.
func TestLocalPipeline(t *testing.T) {
	addr := os.Getenv("SAFEBUS_TEST_VALKEY")
	cent := os.Getenv("SAFEBUS_TEST_CENTRIFUGO")
	if addr == "" && cent == "" {
		t.Skip("disposable local integration not configured")
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" || !strings.HasPrefix(cent, "http://127.0.0.1:") {
		t.Fatal("local test endpoints only")
	}
	key := os.Getenv("SAFEBUS_TEST_CENTRIFUGO_KEY")
	if len(key) < 32 {
		t.Fatal("disposable key required")
	}
	client := redis.NewClient(&redis.Options{Addr: addr, Password: os.Getenv("SAFEBUS_TEST_VALKEY_PASSWORD")})
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	b := &broker{state: valkeyState{client}, out: centrifugo{cent + "/api/publish", key, &http.Client{Timeout: time.Second}}, slots: make(chan struct{}, 2), now: time.Now}
	s := fixture(time.Now())
	s.Topic = "safebus:bus:" + strings.Repeat("d", 64)
	if code := invoke(b, s); code != 204 {
		t.Fatalf("publication failed: %d", code)
	}
	if pending := client.HGet(ctx, cacheKey(s), "pending").Val(); pending != "0" {
		t.Fatal("publication not confirmed")
	}
	if code := invoke(b, s); code != 204 {
		t.Fatalf("duplicate failed: %d", code)
	}
	old := s
	s.Version--
	if code := invoke(b, s); code != 204 {
		t.Fatalf("old version failed: %d", code)
	}
	if v := client.HGet(ctx, cacheKey(old), "version").Val(); v != "123" {
		t.Fatalf("regressed cache: %s", v)
	}
	if expiry := client.TTL(ctx, cacheKey(old)).Val(); expiry <= 0 || expiry > ttl {
		t.Fatalf("unexpected TTL: %s", expiry)
	}
}

func TestGuardianTransportIntegration(t *testing.T) {
	addr := os.Getenv("SAFEBUS_TEST_VALKEY")
	cent := os.Getenv("SAFEBUS_TEST_CENTRIFUGO")
	signing := os.Getenv("SAFEBUS_TEST_CENTRIFUGO_SIGNING_KEY")
	if addr == "" || cent == "" || signing == "" {
		t.Skip("disposable loopback services not configured")
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" || !strings.HasPrefix(cent, "http://127.0.0.1:") {
		t.Fatal("loopback only")
	}
	client := redis.NewClient(&redis.Options{Addr: addr, Password: os.Getenv("SAFEBUS_TEST_VALKEY_PASSWORD")})
	defer client.Close()
	b := &broker{state: valkeyState{client}, out: centrifugo{cent + "/api/publish", os.Getenv("SAFEBUS_TEST_CENTRIFUGO_KEY"), &http.Client{Timeout: time.Second}}, slots: make(chan struct{}, 64), now: time.Now}
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "rehearsal/run.mjs")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "SAFEBUS_REHEARSAL_MODE=loopback",
		"SAFEBUS_REHEARSAL_CENTRIFUGO_URL=" + cent, "SAFEBUS_REHEARSAL_BROKER_URL=" + srv.URL,
		"SAFEBUS_REHEARSAL_SIGNING_KEY=" + signing}
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("transport integration failed: %v\n%s", err, output)
	}
	t.Log(string(output))
	var result struct {
		Result          string `json:"result"`
		OriginalChannel string `json:"originalChannel"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(output), &result); err != nil || result.Result != "PASS" || !channelPattern.MatchString(result.OriginalChannel) {
		t.Fatal("invalid integration result")
	}
	key := "safebus:pipeline:pilot:" + result.OriginalChannel
	if client.HGet(ctx, key, "pending").Val() != "0" || client.HGet(ctx, key, "version").Val() != "4" {
		t.Fatal("incorrect latest cache record")
	}
	if expiry := client.TTL(ctx, key).Val(); expiry <= 0 || expiry > ttl {
		t.Fatal("incorrect cache expiry")
	}
}
