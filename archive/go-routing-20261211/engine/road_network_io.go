package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/gob"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func readRoadNetwork(filename string) (*roadNetwork, error) {
	return readRoadNetworkContext(context.Background(), filename)
}

func readRoadNetworkContext(ctx context.Context, filename string) (*roadNetwork, error) {
	file, err := os.Open(filename)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var format [len(packedRoadMagic)]byte
	if _, err = io.ReadFull(file, format[:]); err != nil {
		return nil, err
	}
	switch string(format[:]) {
	case packedRoadMagic:
		return openRoadPack(filename)
	case roadFileMagic:
		cache, err := legacyRoadCachePath(ctx, file)
		if err != nil {
			return nil, err
		}
		if graph, err := openRoadPack(cache); err == nil {
			return graph, nil
		}
		// Gob decodes the old format into one large object graph. Convert in a
		// short-lived process so none of that heap survives in the route worker.
		executable, err := os.Executable()
		if err != nil {
			return nil, err
		}
		expected := strings.TrimSuffix(filepath.Base(cache), ".rpg")
		cmd := exec.CommandContext(ctx, executable, "--convert-road-map", cache, "--expect-road-digest", expected, filename)
		configureConversionProcess(cmd)
		if detail, err := cmd.CombinedOutput(); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// Another worker may have published the same content-addressed map.
			if graph, alreadyConverted := openRoadPack(cache); alreadyConverted == nil {
				return graph, nil
			}
			return nil, fmt.Errorf("legacy road network conversion failed: %w: %s", err, detail)
		}
		return openRoadPack(cache)
	default:
		return nil, fmt.Errorf("unrecognized RoadPlan road network format")
	}
}

func openRoadPack(filename string) (*roadNetwork, error) {
	mapping, err := mapRoadFile(filename)
	if err != nil {
		return nil, err
	}
	graph, err := decodeRoadPack(mapping.data)
	if err != nil {
		_ = mapping.close()
		return nil, err
	}
	graph.mapping = mapping
	return graph, nil
}

func legacyRoadCachePath(ctx context.Context, source *os.File) (string, error) {
	digest := sha256.New()
	_, _ = io.WriteString(digest, packedRoadMagic)
	_, _ = io.WriteString(digest, roadFileMagic) // the caller consumed the signature
	buffer := make([]byte, 1<<20)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, err := source.Read(buffer)
		_, _ = digest.Write(buffer[:n])
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
	}
	dir := os.Getenv("ROADPLAN_ROAD_CACHE")
	if dir == "" {
		userCache, err := os.UserCacheDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(userCache, "RoadPlan Studio", "routing-core")
	}
	return filepath.Join(dir, fmt.Sprintf("%x.rpg", digest.Sum(nil))), nil
}

func convertRoadNetwork(input, output, expectedDigest string) error {
	source, err := os.Open(input)
	if err != nil {
		return err
	}
	defer source.Close()
	var dataStream io.Reader = source
	digest := sha256.New()
	if expectedDigest != "" {
		_, _ = io.WriteString(digest, packedRoadMagic)
		dataStream = io.TeeReader(source, digest)
	}
	reader := bufio.NewReader(dataStream)
	signature, err := reader.Peek(len(roadFileMagic))
	if err != nil || string(signature) != roadFileMagic {
		return fmt.Errorf("unrecognized legacy road network format")
	}
	_, _ = reader.Discard(len(roadFileMagic))
	body, err := gzip.NewReader(reader)
	if err != nil {
		return err
	}
	defer body.Close()
	var data roadFile
	if err := gob.NewDecoder(body).Decode(&data); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, body); err != nil {
		return err
	}
	if expectedDigest != "" && fmt.Sprintf("%x", digest.Sum(nil)) != expectedDigest {
		return fmt.Errorf("the legacy road network changed during conversion")
	}
	return writeRoadNetwork(output, data)
}
