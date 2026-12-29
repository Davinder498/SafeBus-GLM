package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type writerFunc func(context.Context, []item) ([]outcome, error)

func (w writerFunc) commit(c context.Context, i []item) ([]outcome, error) { return w(c, i) }
func request(r *receiver, token, body string) *httptest.ResponseRecorder {
	q := httptest.NewRequest("POST", "/tracking/v2/location", strings.NewReader(body))
	q.Header.Set("Content-Type", "application/json")
	q.Header.Set("Authorization", token)
	out := httptest.NewRecorder()
	r.ServeHTTP(out, q)
	return out
}
func TestCommitBeforeAcknowledgment(t *testing.T) {
	entered := make(chan []item, 1)
	release := make(chan struct{})
	r := newReceiver(writerFunc(func(ctx context.Context, items []item) ([]outcome, error) {
		entered <- items
		select {
		case <-release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return []outcome{{200, json.RawMessage(`{"accepted":true,"stopTracking":false}`)}}, nil
	}))
	defer r.close()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- request(r, "Bearer abc.def.ghi", `{"eventId":"synthetic"}`) }()
	select {
	case items := <-entered:
		if len(items) != 1 || items[0].Bearer != "Bearer abc.def.ghi" {
			t.Fatal("wrong item")
		}
	case <-time.After(time.Second):
		t.Fatal("writer not called")
	}
	select {
	case <-done:
		t.Fatal("early ACK")
	default:
	}
	close(release)
	select {
	case out := <-done:
		if out.Code != 200 {
			t.Fatal(out.Code)
		}
	case <-time.After(time.Second):
		t.Fatal("no ACK")
	}
}
func TestRejectAndFailClosed(t *testing.T) {
	r := newReceiver(writerFunc(func(context.Context, []item) ([]outcome, error) { return nil, errors.New("commit failed") }))
	defer r.close()
	for _, tc := range []struct {
		token, body string
		code        int
	}{
		{"", "{}", 401}, {"Bearer abc", "[]", 400}, {"Bearer abc", strings.Repeat("a", 4097), 400}, {"Bearer abc", "{}", 503},
	} {
		if out := request(r, tc.token, tc.body); out.Code != tc.code {
			t.Fatalf("got %d want %d", out.Code, tc.code)
		}
	}
}
func TestPrivateWriterRejectsInvalidOutcome(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`[{"status":200,"body":{"accepted":true}}]`))
	}))
	defer srv.Close()
	req := privateWriter{client: &http.Client{Transport: rewriteTransport{target: srv.URL}}}
	if _, err := req.commit(context.Background(), []item{{"Bearer x", json.RawMessage("{}")}}); err == nil {
		t.Fatal("malformed acknowledgment accepted")
	}
}

type rewriteTransport struct{ target string }

func (r rewriteTransport) RoundTrip(q *http.Request) (*http.Response, error) {
	newQ, err := http.NewRequestWithContext(q.Context(), q.Method, r.target+q.URL.Path, q.Body)
	if err != nil {
		return nil, err
	}
	newQ.Header = q.Header
	return http.DefaultTransport.RoundTrip(newQ)
}
