package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fakeStore struct {
	staged, completed int
	pending           bool
}

func (s *fakeStore) stage(context.Context, Snapshot, []byte) (bool, error) {
	s.staged++
	return s.pending, nil
}
func (s *fakeStore) complete(context.Context, Snapshot, []byte) error { s.completed++; return nil }

type fakePublisher struct {
	calls int
	err   error
}

func (p *fakePublisher) publish(context.Context, Snapshot, []byte) error { p.calls++; return p.err }
func fixture(now time.Time) Snapshot {
	lat, lon := 52.1, -113.5
	return Snapshot{Topic: "safebus:bus:" + strings.Repeat("a", 64), Version: 123, RecordedAt: &now, BusNumber: "42", TripStatus: "active", LocationState: "fresh", Latitude: &lat, Longitude: &lon}
}
func invoke(b *broker, x any) int {
	body, _ := json.Marshal(x)
	req := httptest.NewRequest("POST", "/internal/v1/snapshot", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res := httptest.NewRecorder()
	b.ServeHTTP(res, req)
	return res.Code
}
func TestBroker(t *testing.T) {
	now := time.Now()
	st := &fakeStore{pending: true}
	out := &fakePublisher{}
	b := &broker{state: st, out: out, slots: make(chan struct{}, 1), now: func() time.Time { return now }}
	s := fixture(now)
	if n := invoke(b, s); n != 204 || st.completed != 1 || out.calls != 1 {
		t.Fatalf("successful pipeline: %d", n)
	}
	st.pending = false
	if n := invoke(b, s); n != 204 || out.calls != 1 {
		t.Fatalf("duplicate: %d", n)
	}
	s.LocationState = "stale"
	if n := invoke(b, s); n != 400 {
		t.Fatalf("stale coordinates: %d", n)
	}
	s = fixture(now.Add(-121 * time.Second))
	if n := invoke(b, s); n != 400 {
		t.Fatalf("expired coordinates: %d", n)
	}
	s = fixture(now)
	st.pending = true
	out.err = errors.New("down")
	if n := invoke(b, s); n != 503 || st.completed != 1 {
		t.Fatalf("publish failure: %d", n)
	}
	b.slots <- struct{}{}
	if n := invoke(b, s); n != 503 {
		t.Fatalf("bounded queue: %d", n)
	}
	<-b.slots
}
func TestPublisher(t *testing.T) {
	s := fixture(time.Now())
	data, _ := json.Marshal(s)
	for _, tc := range []struct {
		body string
		ok   bool
	}{{`{"result":{}}`, true}, {`{"error":{"code":100}}`, false}, {`{}`, false}} {
		h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/publish" || r.Header.Get("X-API-Key") != "secret" {
				t.Error("bad endpoint or header")
			}
			var q map[string]json.RawMessage
			if json.NewDecoder(r.Body).Decode(&q) != nil || len(q["data"]) == 0 || len(q["idempotency_key"]) == 0 {
				t.Error("bad publication")
			}
			var v uint64
			if json.Unmarshal(q["version"], &v) != nil || v != uint64(s.Version)*2 {
				t.Error("missing or invalid Centrifugo publication version")
			}
			w.Write([]byte(tc.body))
		}))
		p := centrifugo{h.URL + "/api/publish", "secret", h.Client()}
		if e := p.publish(context.Background(), s, data); (e == nil) != tc.ok {
			t.Fatalf("body %s: %v", tc.body, e)
		}
		h.Close()
	}
}

func TestInactiveSnapshotClearsLocation(t *testing.T) {
	now := time.Now()
	s := fixture(now)
	s.TripStatus = "inactive"
	s.LocationState = "inactive"
	if valid(s, now) {
		t.Fatal("inactive coordinates must not be published")
	}
	s.Latitude, s.Longitude, s.AccuracyM = nil, nil, nil
	if !valid(s, now) {
		t.Fatal("inactive transition must reach guardians")
	}
	s.TripStatus = "active"
	if valid(s, now) {
		t.Fatal("inconsistent active and inactive state")
	}
}

func TestPublicationVersion(t *testing.T) {
	fresh := fixture(time.Now())
	stale := fresh
	stale.LocationState = "stale"
	newest := fresh
	newest.Version++
	if !(publicationVersion(fresh) < publicationVersion(stale) &&
		publicationVersion(stale) < publicationVersion(newest)) {
		t.Fatal("equal-version coordinate-free transition must sort before the next committed fix")
	}
	fresh.Version = 9007199254740991
	if publicationVersion(fresh) != 18014398509481982 {
		t.Fatal("publication version lost integer precision")
	}
}
