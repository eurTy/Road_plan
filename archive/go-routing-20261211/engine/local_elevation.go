package main

import (
	"compress/gzip"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type elevationTile struct{ lon, lat int }

type heightRaster struct {
	samples []byte
	side    int
}

type elevationFiles struct {
	files map[elevationTile]string
}

var elevationFilename = regexp.MustCompile(`(?i)^([NS])(\d\d)([EW])(\d{3})\.hgt(\.gz)?$`)

func findElevationFiles(directory string, inputs []string) (*elevationFiles, error) {
	result := &elevationFiles{files: make(map[elevationTile]string)}
	directories := make(map[string]bool)
	for _, input := range inputs {
		parent := filepath.Dir(input)
		directories[parent] = false
		directories[filepath.Join(parent, "elevation")] = false
	}
	if directory != "" {
		directories[filepath.Clean(directory)] = true
	}
	for dir, required := range directories {
		entries, err := os.ReadDir(dir)
		if err != nil {
			if !required && os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		for _, entry := range entries {
			groups := elevationFilename.FindStringSubmatch(entry.Name())
			if entry.IsDir() || groups == nil {
				continue
			}
			lat, _ := strconv.Atoi(groups[2])
			lon, _ := strconv.Atoi(groups[4])
			if strings.EqualFold(groups[1], "S") {
				lat = -lat
			}
			if strings.EqualFold(groups[3], "W") {
				lon = -lon
			}
			tile := elevationTile{lon, lat}
			if _, exists := result.files[tile]; !exists || required {
				result.files[tile] = filepath.Join(dir, entry.Name())
			}
		}
	}
	return result, nil
}

func (e *elevationFiles) fill(vertices []roadVertex, missing []uint32) (int, error) {
	byTile := make(map[elevationTile][]uint32)
	for _, index := range missing {
		point := pointForVertex(vertices[index])
		tile := elevationTile{int(math.Floor(point.lon)), int(math.Floor(point.lat))}
		if e.files[tile] != "" {
			byTile[tile] = append(byTile[tile], index)
		}
	}
	samples := 0
	for tile, indices := range byTile {
		raster, err := loadHeightRaster(e.files[tile])
		if err != nil {
			return 0, err
		}
		for _, index := range indices {
			point := pointForVertex(vertices[index])
			height := raster.sample(point.lon-float64(tile.lon), 1-(point.lat-float64(tile.lat)))
			if height != missingHeight {
				vertices[index].Height = height
				samples++
			}
		}
	}
	return samples, nil
}

func loadHeightRaster(filename string) (heightRaster, error) {
	file, err := os.Open(filename)
	if err != nil {
		return heightRaster{}, err
	}
	defer file.Close()
	var raw io.Reader = file
	if strings.HasSuffix(strings.ToLower(filename), ".gz") {
		decompressed, err := gzip.NewReader(file)
		if err != nil {
			return heightRaster{}, err
		}
		defer decompressed.Close()
		raw = decompressed
	}
	samples, err := io.ReadAll(io.LimitReader(raw, 3601*3601*2+1))
	if err != nil {
		return heightRaster{}, err
	}
	switch len(samples) {
	case 1201 * 1201 * 2:
		return heightRaster{samples, 1201}, nil
	case 3601 * 3601 * 2:
		return heightRaster{samples, 3601}, nil
	default:
		return heightRaster{}, fmt.Errorf("invalid HGT dimensions in %s", filepath.Base(filename))
	}
}

func (r heightRaster) sample(east, south float64) int16 {
	x, y := east*float64(r.side-1), south*float64(r.side-1)
	x0, y0 := min(int(x), r.side-2), min(int(y), r.side-2)
	dx, dy := x-float64(x0), y-float64(y0)
	var total, weight float64
	for j := range 2 {
		for i := range 2 {
			p := 2 * ((y0+j)*r.side + x0 + i)
			height := int16(binary.BigEndian.Uint16(r.samples[p : p+2]))
			if height == missingHeight {
				continue
			}
			w := (1 - math.Abs(float64(i)-dx)) * (1 - math.Abs(float64(j)-dy))
			total += w * float64(height)
			weight += w
		}
	}
	if weight == 0 {
		return missingHeight
	}
	return int16(math.Round(total / weight))
}
