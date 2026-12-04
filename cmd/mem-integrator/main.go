// mem-integrator: small memory file-sync + recall sidecar. One JSON object per
// line on stdio (or --socket PATH): {"id":1,"op":"ping"},
// {"id":2,"op":"sync","file":"/path/MEMORY.md","line":"- fact"},
// {"id":3,"op":"recall","file":"/path/MEMORY.md","query":"fact","limit":5}. --bench
// appends N lines and prices the cached path; kept compact on purpose.
package main
import ("bufio"; "encoding/json"; "errors"; "flag"; "fmt"; "io"; "net"; "os"; "path/filepath"; "strings"; "sync"; "syscall"; "time")
type request struct { ID json.RawMessage `json:"id"`; Op string `json:"op"`; File, Line, Query *string; Limit *int }
// index is the process's view of one file; one sidecar owns a file while it runs.
type index struct { seen map[string]bool; nl bool; file *os.File }
var (mu sync.Mutex; files = map[string]*index{})

func load(path string) *index {
	data, _ := os.ReadFile(path)
	x := &index{seen: map[string]bool{}, nl: len(data) == 0 || data[len(data)-1] == '\n'}
	for _, line := range strings.Split(string(data), "\n") { x.seen[strings.TrimSpace(line)] = true }
	x.file, _ = os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	return x
}

func current(path string) *index {
	if x := files[path]; x != nil { return x }
	x := load(path); files[path] = x; return x
}

func syncLine(path, line string) (bool, error) {
	line = strings.TrimSpace(line)
	if line == "" { return false, errors.New("empty line") }
	x := current(path)
	if x.seen[line] { return false, nil }
	if x.file == nil { return false, errors.New("cannot open " + path) }
	prefix := ""
	if !x.nl { prefix = "\n" }
	if _, err := x.file.WriteString(prefix + line + "\n"); err != nil { return false, err }
	x.seen[line], x.nl = true, true
	return true, nil
}

func recall(path, query string, limit int) ([]map[string]any, error) {
	query = strings.ToLower(query)
	if query == "" { return nil, errors.New("empty query") }
	data, err := os.ReadFile(path); if err != nil { return nil, err }
	if limit < 1 { limit = 1 }
	lines := strings.Split(string(data), "\n")
	hits := make([]map[string]any, 0, limit)
	for i := len(lines) - 1; i >= 0 && len(hits) < limit; i-- {
		if strings.Contains(strings.ToLower(lines[i]), query) {
			hits = append(hits, map[string]any{"line": i + 1, "text": lines[i]})
		}
	}
	return hits, nil
}

func handle(raw []byte) []byte {
	mu.Lock(); defer mu.Unlock()
	var req request; var result any; err := json.Unmarshal(raw, &req)
	if err == nil {
		switch req.Op {
		case "ping": result = "pong"
		case "sync":
			if req.File == nil || req.Line == nil { err = errors.New("sync needs file + line") } else {
				var appended bool; appended, err = syncLine(*req.File, *req.Line); result = map[string]bool{"appended": appended}
			}
		case "recall":
			if req.File == nil || req.Query == nil { err = errors.New("recall needs file + query") } else {
				limit := 5; if req.Limit != nil && *req.Limit >= 0 { limit = *req.Limit }
				var hits []map[string]any; hits, err = recall(*req.File, *req.Query, limit); result = map[string]any{"matches": hits}
			}
		default: err = fmt.Errorf("unknown op: %s", req.Op)
		}
	}
	out := map[string]any{"id": req.ID}
	if err != nil { out["ok"], out["error"] = false, map[string]string{"message": err.Error()} } else { out["ok"], out["result"] = true, result }
	body, _ := json.Marshal(out); return body
}

func serve(r io.Reader, w io.Writer) {
	scanner := bufio.NewScanner(r); scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for scanner.Scan() { if strings.TrimSpace(scanner.Text()) != "" { fmt.Fprintln(w, string(handle(scanner.Bytes()))) } }
}

func serveSocket(path string) {
	os.Remove(path); listener, err := net.Listen("unix", path)
	if err != nil { fmt.Fprintln(os.Stderr, "mem-integrator: bind "+path+": "+err.Error()); os.Exit(1) }
	os.Chmod(path, 0o600)
	for { conn, err := listener.Accept(); if err == nil { go func() { defer conn.Close(); serve(conn, conn) }() } }
}

// naiveLine is the old path, kept only so --bench can price the change.
func naiveLine(path, line string) (bool, error) {
	data, _ := os.ReadFile(path)
	for _, existing := range strings.Split(string(data), "\n") { if strings.TrimSpace(existing) == line { return false, nil } }
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); if err != nil { return false, err }
	defer file.Close()
	if len(data) > 0 && data[len(data)-1] != '\n' { line = "\n" + line }
	_, err = file.WriteString(line + "\n"); return err == nil, err
}

func peakRSS() string {
	var usage syscall.Rusage; syscall.Getrusage(syscall.RUSAGE_SELF, &usage); return fmt.Sprint(usage.Maxrss)
}

func bench(n int) {
	path := filepath.Join(os.TempDir(), fmt.Sprintf("mem-integrator-bench-%d.md", os.Getpid()))
	reset := func() {
		mu.Lock()
		for _, x := range files { if x.file != nil { x.file.Close() } }
		files = map[string]*index{}; mu.Unlock(); os.Remove(path)
	}
	defer reset()
	start := time.Now()
	for i := 0; i < n; i++ {
		if _, err := syncLine(path, fmt.Sprintf("- bench fact %d needle-%d", i, i%10)); err != nil {
			fmt.Println("bench: FAIL sync: " + err.Error()); os.Exit(1)
		}
	}
	fastMs := time.Since(start).Seconds() * 1000
	start = time.Now()
	hits, err := recall(path, "needle-7", 10); recallMs := time.Since(start).Seconds() * 1000
	if err != nil || len(hits) == 0 { fmt.Println("bench: FAIL recall"); os.Exit(1) }
	for _, hit := range hits { if !strings.Contains(hit["text"].(string), "needle-7") { fmt.Println("bench: FAIL recall text"); os.Exit(1) } }
	reset()
	start = time.Now()
	for i := 0; i < n; i++ {
		if _, err := naiveLine(path, fmt.Sprintf("- bench fact %d needle-%d", i, i%10)); err != nil {
			fmt.Println("bench: FAIL naive: " + err.Error()); os.Exit(1)
		}
	}
	naiveMs := time.Since(start).Seconds() * 1000; ratio := naiveMs / fastMs; verdict := "FAIL"
	if ratio >= 100 { verdict = "PASS" }
	fmt.Printf("bench: synced=%d sync_ms=%.0f sync_avg_us=%.1f recall_ms=%.0f hits=%d peak_rss_kb=%s\n", n, fastMs, fastMs*1000/float64(n), recallMs, len(hits), peakRSS())
	fmt.Printf("bench: naive_ms=%.0f fast_ms=%.0f speedup=%.1fx gate=100x %s\n", naiveMs, fastMs, ratio, verdict)
	if verdict == "FAIL" { os.Exit(1) }
}

func main() {
	socket := flag.String("socket", "", "serve on a unix socket instead of stdio")
	runBench := flag.Bool("bench", false, "append N lines, recall, compare paths")
	n := flag.Int("n", 20000, "lines for --bench")
	flag.Parse()
	if *runBench { bench(*n); return }
	if *socket != "" { serveSocket(*socket); return }
	serve(os.Stdin, os.Stdout)
}
