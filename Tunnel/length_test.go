package tunnel

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The tunnel's Go sources keep to the length the Host's do (Host/test/architecture.test.ts): a file
// past fileLimit lines holds more than one job and is split by job. Up to longFileLimit is allowed
// only for a file listed in longFiles with the reason it stays whole. Tests are not counted, as the
// Host's are not.
const (
	fileLimit     = 700
	longFileLimit = 1500
)

// Path from Tunnel/: why it stays whole.
var longFiles = map[string]string{}

func TestNoFileGrowsLongEnoughToHoldSeveralJobs(t *testing.T) {
	var over []string
	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() && (path == "dist" || path == "build" || strings.HasPrefix(entry.Name(), ".")) && path != "." {
			return filepath.SkipDir
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		text, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		lines := strings.Count(string(text), "\n") + 1
		limit := fileLimit
		if _, long := longFiles[path]; long {
			limit = longFileLimit
		}
		if lines > limit {
			over = append(over, fmt.Sprintf("%s: %d", path, lines))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(over) > 0 {
		t.Errorf("按职责拆开：%s", strings.Join(over, "，"))
	}
}
