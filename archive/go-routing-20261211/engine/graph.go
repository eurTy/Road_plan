package main

import "math"

// Each row is an inclusive range of vertices that follows the same directed way.
type graphRow struct {
	Start int     `json:"start"`
	End   int     `json:"end"`
	Tags  string  `json:"tags"`
	DistM float64 `json:"distM"`
}

type GraphData struct {
	Coordinates [][]float64 `json:"coordinates"`
	Rows        []*graphRow `json:"rows"`
	Complete    bool        `json:"complete"`
	DistanceM   float64     `json:"distanceM"`
}

const graphEarthRadius = 6371008.8

func graphDistance(lon1, lat1, lon2, lat2 float64) float64 {
	if lon1 == lon2 && lat1 == lat2 {
		return 0
	}
	const radians = math.Pi / 180
	dx, dy := math.Sin((lon2-lon1)*radians/2), math.Sin((lat2-lat1)*radians/2)
	a := dy*dy + math.Cos(lat1*radians)*math.Cos(lat2*radians)*dx*dx
	return graphEarthRadius * 2 * math.Atan2(math.Sqrt(a), math.Sqrt(math.Max(0, 1-a)))
}
