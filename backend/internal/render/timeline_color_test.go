package render

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A color is the one free-form string the timeline puts into the filter graph
// outside a quoted value, so it has to come out as a color and nothing else.
func TestCssColorToFF(t *testing.T) {
	cases := []struct{ in, fallback, want string }{
		{"", "black", "black"},
		{"#000000", "white", "0x000000"},
		{"#FFAA00", "white", "0xFFAA00"},
		{" #ffaa0080 ", "white", "0xffaa0080"},
		// Shorthand is expanded: ffmpeg reads hex colors as RRGGBB[AA] only.
		{"#fa0", "white", "0xffaa00"},
		{"#fa08", "white", "0xffaa0088"},
		{"rgb(255, 170, 0)", "white", "0xFFAA00@1.00"},
		{"rgba(255,170,0,0.5)", "white", "0xFFAA00@0.50"},
		// Out-of-range channels clamp rather than widening the hex field.
		{"rgba(999,-5,0,7)", "white", "0xFF0000@1.00"},
		// Anything else is not a color and falls back.
		{"#12345", "white", "white"},
		{"#gggggg", "white", "white"},
		{"#000000:x=0", "black", "black"},
		{"#fff,drawtext=textfile=/etc/passwd", "white", "white"},
		{"#fff[a];movie=/etc/passwd[b]", "white", "white"},
		{"#fff'", "white", "white"},
		{"rgb(1,2", "white", "white"},
		{"rgb(", "white", "white"},
		{"rgba()", "white", "white"},
		{"rgb(1,2,NaN)", "white", "white"},
		{"rgba(1,2,3,NaN)", "white", "white"},
		{"rgb(1,2,3):x=0", "white", "white"},
		{"red", "white", "white"},
		{"black@0.5,nullsink", "white", "white"},
	}
	for _, c := range cases {
		if got := cssColorToFF(c.in, c.fallback); got != c.want {
			t.Errorf("cssColorToFF(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// hostileColor carries filter-graph syntax after a valid-looking color.
const hostileColor = "#ffffff,drawtext=textfile=/etc/hostname:fontcolor=white"

func hostileProject() *TimelineProject {
	p := &TimelineProject{}
	p.Stage.Width = 320
	p.Stage.Height = 180
	p.Fps = 10
	p.DurationFrames = 10
	p.Background = hostileColor
	p.Tracks = []TimelineTrack{{
		ID: "t1", Kind: "text",
		Clips: []TimelineClip{{
			ID: "c1", StartFrame: 0, InFrame: 0, OutFrame: 10, Speed: 1,
			Title:         &TimelineTitle{Text: "Title", Color: hostileColor, Background: hostileColor},
			TransitionIn:  &TimelineTransition{Type: "dipToColor", DurationFrames: 3, Color: hostileColor},
			TransitionOut: &TimelineTransition{Type: "dipToColor", DurationFrames: 3, Color: hostileColor},
		}},
	}}
	p.Captions = []TimelineCaptions{{
		Style: map[string]any{"burnIn": true, "color": hostileColor, "background": hostileColor},
		Cues:  []TimelineCue{{StartFrame: 0, EndFrame: 10, Text: "Cue"}},
	}}
	return p
}

// Every color field of a project reaches the graph through cssColorToFF; a
// value that is not a color must not add a filter or an option to it.
func TestBuildTimelineArgs_ColorFieldsStayColors(t *testing.T) {
	none := func(string) (StagedAsset, bool) { return StagedAsset{}, false }
	args, err := BuildTimelineArgs(hostileProject(), none, TimelineOptions{DrawText: true}, "/tmp/out.mp4")
	if err != nil {
		t.Fatal(err)
	}
	graph := ""
	for i, a := range args {
		if a == "-filter_complex" && i+1 < len(args) {
			graph = args[i+1]
		}
	}
	if graph == "" {
		t.Fatal("no filter graph built")
	}
	if strings.Contains(graph, "textfile") || strings.Contains(graph, "/etc/hostname") {
		t.Fatalf("a color field reached the filter graph as filter syntax:\n%s", graph)
	}
	// Two drawtext filters are expected: the title and the caption cue.
	if n := strings.Count(graph, "drawtext="); n != 2 {
		t.Fatalf("drawtext filters = %d, want 2:\n%s", n, graph)
	}
}

// The same project through a real ffmpeg, where one is installed with
// drawtext: the export must succeed (a rejected color falls back, it does not
// fail the render) and the graph must not have opened any file.
func TestRenderTimeline_HostileColorsRender(t *testing.T) {
	bin, err := exec.LookPath("ffmpeg")
	if err != nil || !ffmpegHasFilter(bin, "drawtext") {
		t.Skip("ffmpeg with drawtext not available")
	}
	none := func(string) (StagedAsset, bool) { return StagedAsset{}, false }
	out := filepath.Join(t.TempDir(), "out.mp4")
	args, err := BuildTimelineArgs(hostileProject(), none, TimelineOptions{DrawText: true}, out)
	if err != nil {
		t.Fatal(err)
	}
	if b, err := exec.CommandContext(context.Background(), bin, args...).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v\n%s", err, b)
	}
	if st, err := os.Stat(out); err != nil || st.Size() == 0 {
		t.Fatalf("no output written: %v", err)
	}
}
