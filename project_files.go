package main

import (
	"errors"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
)

func (a *app) openProjectRoot(path string) (*os.Root, string, error) {
	if filepath.IsAbs(path) {
		for _, root := range a.roots {
			relative, err := filepath.Rel(root, path)
			if err == nil && filepath.IsLocal(relative) {
				base, err := os.OpenRoot(root)
				return base, relative, err
			}
		}
	}
	return nil, "", errors.New("请选择飞牛应用设置中已授权的目录")
}

func (a *app) directoryEntries(dir string) ([]os.DirEntry, error) {
	base, relative, err := a.openProjectRoot(dir)
	if err != nil {
		return nil, err
	}
	defer base.Close()
	entries, err := fs.ReadDir(base.FS(), relative)
	if err != nil {
		return nil, errors.New("无法列出此目录的内容")
	}
	return entries, nil
}

func (a *app) authorizedParent(dir string) string {
	if candidate := filepath.Dir(dir); candidate != dir {
		parent, _ := a.workdir(candidate)
		return parent
	}
	return ""
}

func (a *app) browseFiles(path string) (any, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("文件链接需要使用 NAS 绝对路径")
	}
	path = filepath.Clean(path)
	dir, err := a.workdir(path)
	name := ""
	if err != nil {
		dir, err = a.workdir(filepath.Dir(path))
		if err != nil {
			return nil, err
		}
		name = filepath.Base(path)
	}
	entries, err := a.directoryEntries(dir)
	if err != nil {
		return nil, err
	}
	files := make([]object, 0, len(entries))
	found := name == ""
	for _, entry := range entries {
		if !entry.IsDir() && !entry.Type().IsRegular() {
			continue
		}
		selected := !entry.IsDir() && entry.Name() == name
		found = found || selected
		files = append(files, object{
			"name": entry.Name(), "path": filepath.Join(dir, entry.Name()),
			"directory": entry.IsDir(), "selected": selected,
		})
	}
	return object{"path": dir, "parent": a.authorizedParent(dir), "entries": files, "found": found}, nil
}

func (a *app) downloadProjectFile(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		http.Error(w, "无效的应用请求", http.StatusForbidden)
		return
	}
	path := r.URL.Query().Get("path")
	if !filepath.IsAbs(path) {
		http.Error(w, "文件链接需要使用 NAS 绝对路径", http.StatusBadRequest)
		return
	}
	path = filepath.Clean(path)
	dir, err := a.workdir(filepath.Dir(path))
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	path = filepath.Join(dir, filepath.Base(path))
	base, relative, err := a.openProjectRoot(path)
	if err != nil {
		http.Error(w, "无法访问该文件", http.StatusForbidden)
		return
	}
	defer base.Close()
	info, err := base.Lstat(relative)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	file, err := base.OpenFile(relative, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(path)}))
	http.ServeContent(w, r, info.Name(), info.ModTime(), file)
}
