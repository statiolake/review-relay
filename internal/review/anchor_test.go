package review

import (
	"strings"
	"testing"
)

func TestAnAnchorFindsItsLines(t *testing.T) {
	const before = "func a() {\n\treturn 1\n}\n\nfunc b() {\n\treturn 2\n}\n\nfunc c() {\n\treturn 3\n}"
	for _, c := range []struct {
		name       string
		start, end int
		now        string
		want       int // -1: gone
	}{
		{"as it was", 5, 5, before, 5},
		{"lines added above", 5, 5, "// one\n// two\n" + before, 7},
		{"lines taken away above", 5, 5, strings.TrimPrefix(before, "func a() {\n\treturn 1\n}\n\n"), 1},
		{"its line changed", 5, 5, strings.Replace(before, "return 2", "return 4", 1), -1},
		{"one of its lines changed", 4, 6, strings.Replace(before, "return 2", "return 4", 1), -1},
		{"a brace, its function moved past another", 6, 6,
			"func b() {\n\treturn 2\n}\n\nfunc a() {\n\treturn 1\n}\n\nfunc c() {\n\treturn 3\n}", 2},
		{"a brace, as many lines added as reach the next one", 2, 2,
			"func z() {\n\treturn 0\n}\n\n" + before, 6},
		{"a brace whose surroundings are gone", 6, 6, "x {\n1\n}\ny {\n2\n}\nz", -1},
		{"nothing left", 5, 5, "", -1},
	} {
		t.Run(c.name, func(t *testing.T) {
			a := AnchorOf(strings.Split(before, "\n"), c.start, c.end)
			at, found := a.Find(strings.Split(c.now, "\n"), c.start)
			if !found {
				at = -1
			}
			if at != c.want {
				t.Errorf("found at %d, want %d", at, c.want)
			}
		})
	}
	// Nothing known of the surroundings: the nearest.
	if at, found := (Anchor{Text: []string{"}"}}).Find(strings.Split(before, "\n"), 7); !found || at != 6 {
		t.Errorf("the nearest: %d %v", at, found)
	}
	if AnchorOf([]string{"one"}, 0, 1) != nil {
		t.Error("an anchor outside the file")
	}
}
