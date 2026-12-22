package review

import (
	"slices"
	"strings"
)

// Anchor is what a range of lines said when something was written on it, so
// that it is found again after later edits.
type Anchor struct {
	Text []string `json:"text"`
	// Before and After are the lines around it (ContextLines at most), which
	// tell it from the same text elsewhere: a brace, an empty line.
	Before []string `json:"before,omitempty"`
	After  []string `json:"after,omitempty"`
	// File is the content of the file the location was given against (an id
	// of the caller's). While the file is still that, the location holds as
	// it is: an editor gives those of a buffer it has not saved.
	File string `json:"file,omitempty"`
}

// ContextLines is how many lines around a range its anchor keeps.
const ContextLines = 3

// AnchorOf is the anchor of lines[start..end], or nil when that is not in lines.
func AnchorOf(lines []string, start, end int) *Anchor {
	if start < 0 || end < start || end >= len(lines) {
		return nil
	}
	return &Anchor{
		Text:   slices.Clone(lines[start : end+1]),
		Before: slices.Clone(lines[max(0, start-ContextLines):start]),
		After:  slices.Clone(lines[end+1 : min(len(lines), end+1+ContextLines)]),
	}
}

// Find is where a's text begins in lines now, start being where it was. Of
// several places it is the one with the most of the lines around it, then
// the nearest to start. Without its text it is gone; so it is when the text
// is in several places and none has any of the lines around it.
func (a Anchor) Find(lines []string, start int) (at int, found bool) {
	best, places := -1, 0
	for i := 0; len(a.Text) > 0 && i+len(a.Text) <= len(lines); i++ {
		if !slices.Equal(lines[i:i+len(a.Text)], a.Text) {
			continue
		}
		places++
		around := a.around(lines, i)
		if around > best || around == best && distance(i, start) < distance(at, start) {
			at, best = i, around
		}
	}
	if places == 0 || places > 1 && best == 0 && len(a.Before)+len(a.After) > 0 {
		return 0, false
	}
	return at, true
}

// around weighs the lines around a's text that are around place i too, going
// outwards until one differs: the nearer, the more. An empty line is like any
// other, and weighs nothing.
func (a Anchor) around(lines []string, i int) int {
	n := 0
	count := func(text string, away int) {
		if strings.TrimSpace(text) != "" {
			n += ContextLines - away
		}
	}
	for k := 1; k <= min(len(a.Before), ContextLines) && i-k >= 0 && lines[i-k] == a.Before[len(a.Before)-k]; k++ {
		count(lines[i-k], k-1)
	}
	end := i + len(a.Text)
	for k := 0; k < min(len(a.After), ContextLines) && end+k < len(lines) && lines[end+k] == a.After[k]; k++ {
		count(lines[end+k], k)
	}
	return n
}

func distance(a, b int) int { return max(a-b, b-a) }
