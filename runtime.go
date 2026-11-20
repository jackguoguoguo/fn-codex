package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const registry = "https://registry.npmjs.org/@openai%2fcodex/"
const vendor = "package/vendor/x86_64-unknown-linux-musl/"
const archiveLimit = 512 << 20

var stableVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
var downloadClient = &http.Client{
	Timeout: 8 * time.Minute,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return errors.New("官方仓库下载发生重定向")
	},
}

type versions struct {
	Current  string `json:"current"`
	Previous string `json:"previous"`
}

type runtimeStatus struct {
	versions
	Latest     string `json:"latest"`
	Phase      string `json:"phase"`
	Error      string `json:"error"`
	CheckError string `json:"checkError"`
}

func fetch(ctx context.Context, url string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := downloadClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("官方 npm 仓库返回 HTTP %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func metadata(ctx context.Context, spec string, dst any) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	body, err := fetch(ctx, registry+spec)
	if err != nil {
		return err
	}
	defer body.Close()
	return json.NewDecoder(io.LimitReader(body, 1<<20)).Decode(dst)
}

func latestVersion(ctx context.Context) (string, error) {
	var data struct{ Version string }
	if err := metadata(ctx, "latest", &data); err != nil {
		return "", err
	}
	if !stableVersion.MatchString(data.Version) {
		return "", errors.New("官方 npm 仓库未返回稳定版版本号")
	}
	return data.Version, nil
}

func downloadCLI(ctx context.Context, runtimeDir, version string) (string, error) {
	var spec struct {
		Name, Version string
		Dist          struct{ Tarball, Integrity string }
	}
	if err := metadata(ctx, version+"-linux-x64", &spec); err != nil {
		return "", err
	}
	expectedURL := "https://registry.npmjs.org/@openai/codex/-/codex-" + version + "-linux-x64.tgz"
	if spec.Name != "@openai/codex" || spec.Version != version+"-linux-x64" || spec.Dist.Tarball != expectedURL {
		return "", errors.New("官方 CLI 软件包信息异常")
	}
	encoded, ok := strings.CutPrefix(spec.Dist.Integrity, "sha512-")
	expected, err := base64.StdEncoding.DecodeString(encoded)
	if !ok || err != nil || len(expected) != sha512.Size {
		return "", errors.New("官方 CLI 软件包缺少 SHA-512 校验值")
	}
	archive, err := os.CreateTemp(runtimeDir, "codex-*.tgz")
	if err != nil {
		return "", err
	}
	defer os.Remove(archive.Name())
	defer archive.Close()
	body, err := fetch(ctx, expectedURL)
	if err != nil {
		return "", err
	}
	hash := sha512.New()
	size, err := io.Copy(io.MultiWriter(archive, hash), io.LimitReader(body, archiveLimit+1))
	body.Close()
	if err != nil {
		return "", err
	}
	if size > archiveLimit || string(hash.Sum(nil)) != string(expected) {
		return "", errors.New("官方 CLI 下载文件校验失败")
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp(runtimeDir, version+"-")
	if err != nil {
		return "", err
	}
	if err := unpackCLI(archive, dir); err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}

func unpackCLI(archive io.Reader, dir string) error {
	gz, err := gzip.NewReader(archive)
	if err != nil {
		return err
	}
	defer gz.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	files := tar.NewReader(io.LimitReader(gz, 1<<30))
	for {
		h, err := files.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		name, ok := strings.CutPrefix(h.Name, vendor)
		if !ok || h.Typeflag != tar.TypeReg {
			continue
		}
		path, err := filepath.Localize(name)
		if err != nil {
			return err
		}
		if err := root.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		out, err := root.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600|os.FileMode(h.Mode)&0100)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, files)
		if closeErr := out.Close(); copyErr != nil || closeErr != nil {
			return errors.Join(copyErr, closeErr)
		}
	}
	info, err := root.Stat("bin/codex")
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0100 == 0 {
		return errors.New("官方 CLI 软件包中缺少可执行文件 bin/codex")
	}
	return nil
}

func (a *app) binary(version string) string {
	return filepath.Join(a.runtime, version, "bin", "codex")
}

func (a *app) saveVersions(v versions) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	temp := filepath.Join(a.runtime, "versions.tmp")
	if err := os.WriteFile(temp, data, 0600); err != nil {
		return err
	}
	return os.Rename(temp, filepath.Join(a.runtime, "versions.json"))
}

func (a *app) probe(binary string) error {
	dir, err := os.MkdirTemp(a.runtime, "probe-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	c, err := startCodex(a.ctx, binary, dir, a.workspace)
	if err != nil {
		return err
	}
	defer func() { c.stop(); <-c.done }()
	_, err = c.call(a.ctx, "account/read", object{"refreshToken": false})
	if err == nil {
		_, err = c.call(a.ctx, "thread/list", object{"limit": 1})
	}
	return err
}

func (a *app) checkVersion() (string, error) {
	version, err := latestVersion(a.ctx)
	a.mu.Lock()
	defer a.mu.Unlock()
	if err != nil {
		a.status.CheckError = err.Error()
	} else {
		a.status.Latest = version
		a.status.CheckError = ""
	}
	return version, err
}

// Called with the application lock held.
func (a *app) changeRuntime(action string) error {
	if err := a.ctx.Err(); err != nil {
		return err
	}
	if a.localCLI != "" {
		return errors.New("开发模式使用本机 CLI")
	}
	if a.status.Phase != "" {
		return errors.New("CLI 安装或切换正在进行")
	}
	next := a.status.Latest
	if action == "rollback" {
		next = a.status.Previous
		if next == "" {
			return errors.New("没有可回退的 CLI 版本")
		}
	}
	if action == "retry" && a.status.Current != "" {
		next = a.status.Current
	}
	if next == a.status.Current && a.live() != nil {
		return errors.New("当前已使用此 CLI 版本")
	}
	a.status.Error = ""
	a.status.Phase = "downloading"
	a.workers.Go(func() { a.prepareRuntime(next, action) })
	return nil
}

func (a *app) prepareRuntime(next, action string) {
	err := a.installRuntime(next, action)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.status.Phase = ""
	if err != nil {
		a.status.Error = err.Error()
	}
}

func (a *app) installRuntime(next, action string) error {
	if next == "" {
		var err error
		next, err = a.checkVersion()
		if err != nil {
			return err
		}
	}
	if !stableVersion.MatchString(next) {
		return errors.New("无效的 CLI 版本")
	}
	binary := a.binary(next)
	_, err := os.Stat(binary)
	if errors.Is(err, os.ErrNotExist) && action != "rollback" {
		staged, err := downloadCLI(a.ctx, a.runtime, next)
		if err != nil {
			return err
		}
		defer os.RemoveAll(staged)
		a.setPhase("verifying")
		if err := a.probe(filepath.Join(staged, "bin", "codex")); err != nil {
			return fmt.Errorf("新版 CLI 验证失败：%w", err)
		}
		if err := os.Rename(staged, filepath.Dir(filepath.Dir(binary))); err != nil {
			return err
		}
	} else {
		if err != nil {
			return err
		}
		a.setPhase("verifying")
		if err := a.probe(binary); err != nil {
			return fmt.Errorf("CLI 验证失败：%w", err)
		}
	}
	a.setPhase("waiting")
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		a.mu.Lock()
		current := a.live()
		if current == nil || !current.busy() {
			err := a.activateRuntime(next)
			a.mu.Unlock()
			return err
		}
		a.mu.Unlock()
		select {
		case <-tick.C:
		case <-a.ctx.Done():
			return a.ctx.Err()
		}
	}
}

func (a *app) setPhase(phase string) {
	a.mu.Lock()
	a.status.Phase = phase
	a.mu.Unlock()
}

// Called with the application lock held.
func (a *app) activateRuntime(next string) error {
	old := a.status.versions
	if a.cli != nil {
		a.cli.stop()
		<-a.cli.done
		a.cli = nil
	}
	newVersions := old
	if old.Current != next {
		newVersions = versions{Current: next, Previous: old.Current}
	}
	c, err := startCodex(a.ctx, a.binary(next), a.home, a.workspace)
	if err == nil {
		err = a.saveVersions(newVersions)
		if err == nil {
			a.status.versions = newVersions
			a.setCLI(c)
			if old.Previous != "" && old.Previous != newVersions.Previous && old.Previous != next {
				_ = os.RemoveAll(filepath.Join(a.runtime, old.Previous))
			}
			return nil
		}
		c.stop()
		<-c.done
	}
	if old.Current != "" && old.Current != next {
		previous, restoreErr := startCodex(a.ctx, a.binary(old.Current), a.home, a.workspace)
		if restoreErr == nil {
			a.setCLI(previous)
		}
		err = errors.Join(err, restoreErr)
	}
	return fmt.Errorf("CLI 切换失败：%w", err)
}
