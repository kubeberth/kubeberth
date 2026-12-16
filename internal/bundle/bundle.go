package bundle

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/go-containerregistry/pkg/authn"
	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/tarball"
)

type Manifest struct {
	FormatVersion string    `json:"formatVersion"`
	ChartName     string    `json:"chartName"`
	ChartVersion  string    `json:"chartVersion"`
	Arch          string    `json:"arch"`
	Images        []string  `json:"images"`
	CreatedAt     time.Time `json:"createdAt"`
}

type LoadedBundle struct {
	Manifest   Manifest `json:"manifest"`
	ChartBytes []byte   `json:"-"`
	BundlePath string   `json:"bundlePath"`
}

type PushImageResult struct {
	SourceImage string `json:"sourceImage"`
	TargetImage string `json:"targetImage"`
	Status      string `json:"status"` // pushed | error
	Error       string `json:"error,omitempty"`
}

// PackOfflineBundle pulls all required container images in pure Go (zero Docker CLI dependency)
// and packs manifest.json + chart.tgz + images.tar into a single air-gapped .tar.gz bundle.
func PackOfflineBundle(ctx context.Context, chartName, chartVersion, arch string, chartTGZ []byte, images []string, out io.Writer) (*Manifest, error) {
	if arch == "" {
		arch = "amd64"
	}
	manifest := &Manifest{
		FormatVersion: "v1",
		ChartName:     chartName,
		ChartVersion:  chartVersion,
		Arch:          arch,
		Images:        images,
		CreatedAt:     time.Now().UTC(),
	}

	// Pull images into a temp images.tar via go-containerregistry.
	var imagesTarPath string
	if len(images) > 0 {
		tmpFile, err := os.CreateTemp("", "kb-images-*.tar")
		if err != nil {
			return nil, fmt.Errorf("create temp images tar: %w", err)
		}
		imagesTarPath = tmpFile.Name()
		_ = tmpFile.Close()
		defer os.Remove(imagesTarPath)

		tagToImg := make(map[name.Tag]v1.Image, len(images))
		platform := v1.Platform{OS: "linux", Architecture: arch}
		for _, imgStr := range images {
			ref, err := name.ParseReference(imgStr)
			if err != nil {
				return nil, fmt.Errorf("parse image ref %q: %w", imgStr, err)
			}
			img, err := remote.Image(ref, remote.WithContext(ctx), remote.WithPlatform(platform), remote.WithAuthFromKeychain(authn.DefaultKeychain))
			if err != nil {
				// Retry without explicit platform in case it's a single-arch manifest.
				img, err = remote.Image(ref, remote.WithContext(ctx), remote.WithAuthFromKeychain(authn.DefaultKeychain))
				if err != nil {
					return nil, fmt.Errorf("pull image %q: %w", imgStr, err)
				}
			}
			tag, err := name.NewTag(imgStr)
			if err != nil {
				tag, _ = name.NewTag(ref.Context().Name() + ":latest")
			}
			tagToImg[tag] = img
		}
		if err := tarball.MultiWriteToFile(imagesTarPath, tagToImg); err != nil {
			return nil, fmt.Errorf("write offline images tar: %w", err)
		}
	}

	gw := gzip.NewWriter(out)
	tw := tar.NewWriter(gw)
	now := time.Now().UTC()

	manifestBytes, _ := json.MarshalIndent(manifest, "", "  ")
	if err := writeTarBytes(tw, "manifest.json", manifestBytes, now); err != nil {
		return nil, err
	}
	if err := writeTarBytes(tw, "chart.tgz", chartTGZ, now); err != nil {
		return nil, err
	}
	if imagesTarPath != "" {
		st, err := os.Stat(imagesTarPath)
		if err != nil {
			return nil, err
		}
		hdr := &tar.Header{Name: "images.tar", Mode: 0o644, Size: st.Size(), ModTime: now}
		if err := tw.WriteHeader(hdr); err != nil {
			return nil, err
		}
		f, err := os.Open(imagesTarPath)
		if err != nil {
			return nil, err
		}
		_, copyErr := io.Copy(tw, f)
		_ = f.Close()
		if copyErr != nil {
			return nil, copyErr
		}
	}

	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	return manifest, nil
}

// InspectOfflineBundle reads manifest.json and chart.tgz from a KubeBerth offline bundle (or plain .tgz chart).
func InspectOfflineBundle(bundlePath string) (*LoadedBundle, error) {
	f, err := os.Open(bundlePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	gr, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("open gzip bundle: %w", err)
	}
	defer gr.Close()

	tr := tar.NewReader(gr)
	loaded := &LoadedBundle{BundlePath: bundlePath}
	foundManifest := false
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch filepath.Clean(hdr.Name) {
		case "manifest.json":
			b, err := io.ReadAll(tr)
			if err != nil {
				return nil, err
			}
			_ = json.Unmarshal(b, &loaded.Manifest)
			foundManifest = true
		case "chart.tgz":
			b, err := io.ReadAll(tr)
			if err != nil {
				return nil, err
			}
			loaded.ChartBytes = b
		}
	}
	// If user passed a plain Helm chart .tgz directly to `kubeberth deliver --bundle app.tgz`, support it seamlessly!
	if !foundManifest {
		raw, err := os.ReadFile(bundlePath)
		if err != nil {
			return nil, err
		}
		loaded.ChartBytes = raw
		loaded.Manifest = Manifest{
			FormatVersion: "plain-chart",
			ChartName:     strings.TrimSuffix(filepath.Base(bundlePath), filepath.Ext(bundlePath)),
		}
	}
	return loaded, nil
}

// PushBundleImages extracts images.tar from an offline bundle and pushes every image directly
// into the target private registry (pure Go, supports HTTP/self-signed private Harbor registries).
func PushBundleImages(ctx context.Context, bundlePath, targetRegistry, username, password string, insecure bool) ([]PushImageResult, error) {
	targetRegistry = strings.TrimRight(strings.TrimSpace(targetRegistry), "/")
	if targetRegistry == "" {
		return nil, fmt.Errorf("target private registry prefix is required")
	}

	tmpDir, err := os.MkdirTemp("", "kb-unpack-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	imagesTarPath := filepath.Join(tmpDir, "images.tar")
	if err := extractFileFromTarGz(bundlePath, "images.tar", imagesTarPath); err != nil {
		return nil, fmt.Errorf("extract images.tar from bundle: %w", err)
	}

	opener := func() (io.ReadCloser, error) {
		return os.Open(imagesTarPath)
	}
	manifestList, err := tarball.LoadManifest(opener)
	if err != nil {
		return nil, fmt.Errorf("read images.tar manifest: %w", err)
	}

	var opts []remote.Option
	opts = append(opts, remote.WithContext(ctx))
	if username != "" || password != "" {
		opts = append(opts, remote.WithAuth(&authn.Basic{Username: username, Password: password}))
	} else {
		opts = append(opts, remote.WithAuthFromKeychain(authn.DefaultKeychain))
	}
	if insecure {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
		opts = append(opts, remote.WithTransport(tr))
	}

	var nameOpts []name.Option
	if insecure {
		nameOpts = append(nameOpts, name.Insecure)
	}

	var results []PushImageResult
	for _, desc := range manifestList {
		for _, repoTag := range desc.RepoTags {
			srcTag, err := name.NewTag(repoTag)
			if err != nil {
				results = append(results, PushImageResult{SourceImage: repoTag, Status: "error", Error: err.Error()})
				continue
			}
			img, err := tarball.Image(opener, &srcTag)
			if err != nil {
				results = append(results, PushImageResult{SourceImage: repoTag, Status: "error", Error: err.Error()})
				continue
			}
			// Match KubeBerth chart helper: <targetRegistry>/<baseImageName>:<tag>
			baseRepo := srcTag.RepositoryStr()
			if idx := strings.LastIndex(baseRepo, "/"); idx >= 0 {
				baseRepo = baseRepo[idx+1:]
			}
			dstStr := fmt.Sprintf("%s/%s:%s", targetRegistry, baseRepo, srcTag.TagStr())
			dstRef, err := name.NewTag(dstStr, nameOpts...)
			if err != nil {
				results = append(results, PushImageResult{SourceImage: repoTag, TargetImage: dstStr, Status: "error", Error: err.Error()})
				continue
			}
			if err := remote.Write(dstRef, img, opts...); err != nil {
				results = append(results, PushImageResult{SourceImage: repoTag, TargetImage: dstStr, Status: "error", Error: err.Error()})
				continue
			}
			results = append(results, PushImageResult{SourceImage: repoTag, TargetImage: dstStr, Status: "pushed"})
		}
	}
	return results, nil
}

func extractFileFromTarGz(tarGzPath, targetName, dstPath string) error {
	f, err := os.Open(tarGzPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			return fmt.Errorf("%s not found in offline bundle", targetName)
		}
		if err != nil {
			return err
		}
		if filepath.Clean(hdr.Name) == targetName {
			out, err := os.Create(dstPath)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, tr)
			_ = out.Close()
			return copyErr
		}
	}
}

func writeTarBytes(tw *tar.Writer, name string, data []byte, mod time.Time) error {
	hdr := &tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), ModTime: mod}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err := io.Copy(tw, bytes.NewReader(data))
	return err
}
