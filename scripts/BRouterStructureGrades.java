package btools.router;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import btools.expressions.BExpressionContextWay;
import btools.mapaccess.GeometryDecoder;
import btools.mapaccess.NodesCache;
import btools.mapaccess.OsmLink;
import btools.mapaccess.OsmNode;
import btools.mapaccess.OsmNodesMap;
import btools.mapaccess.OsmTransferNode;
import btools.util.CheapRuler;

/** Resolves the original elevations of both ends of an unbranched RD5 structure. */
final class BRouterStructureGrades implements AutoCloseable {
  private static final int NON_ROAD = -1, ROAD = 0, BRIDGE = 1, TUNNEL = 2;
  private static final int MAX_STRUCTURE_LINKS = 256;
  private static final int MAX_CACHED_LINKS = 8192;
  private static final double MAX_PORTAL_GRADE = 0.35;
  private static final double ELEVATION_NOISE_METRES = 1.5;
  private static final Leg UNKNOWN = new Leg(0, 0, 0);

  record Leg(double start, double risePerMetre, int length) {
    short elevation(double metres) { return (short) Math.round(4 * (start + risePerMetre * metres)); }
    Leg reversed() { return new Leg(start + risePerMetre * length, -risePerMetre, length); }
  }

  private record Edge(long low, long high, int kind, byte[] geometry) {
    @Override public int hashCode() {
      return 31 * (31 * (31 * Long.hashCode(low) + Long.hashCode(high)) + kind) + Arrays.hashCode(geometry);
    }
    @Override public boolean equals(Object value) {
      return value instanceof Edge edge && low == edge.low && high == edge.high && kind == edge.kind
        && Arrays.equals(geometry, edge.geometry);
    }
  }

  private record Step(Edge edge, boolean forward, int length) { }

  private final File segments;
  private final BExpressionContextWay tags;
  private final boolean forceSecondaryData;
  private final int[] lookup;
  private final int highway, route, bridge, tunnel, ferry, noBridge, noTunnel, culvert;
  private NodesCache reader;
  private final GeometryDecoder geometry = new GeometryDecoder();
  private final Map<byte[], Integer> mainKinds = new IdentityHashMap<>();
  private final Map<Edge, Leg> grades = new HashMap<>();
  private final Map<Long, Boolean> portals = new HashMap<>();

  BRouterStructureGrades(File segments, RoutingContext context) {
    this.segments = segments;
    tags = context.expctxWay;
    forceSecondaryData = context.forceSecondaryData;
    lookup = tags.createNewLookupData();
    highway = tags.getLookupKey("highway");
    route = tags.getLookupKey("route");
    bridge = tags.getLookupKey("bridge");
    tunnel = tags.getLookupKey("tunnel");
    for (int key : new int[]{highway, route, bridge, tunnel}) {
      if (key >= 0) tags.markLookupIdxUsed(key);
    }
    ferry = lookupValue("route", route, "ferry");
    noBridge = lookupValue("bridge", bridge, "no");
    noTunnel = lookupValue("tunnel", tunnel, "no");
    culvert = lookupValue("tunnel", tunnel, "culvert");
  }

  Leg get(OsmNode from, OsmNode to, OsmLink link) {
    int kind = linkKind(link);
    if (kind <= ROAD) return null;
    Edge key = edge(from, to, link, kind);
    Leg cached = grades.get(key);
    if (cached == null) {
      if (grades.size() >= MAX_CACHED_LINKS) grades.clear();
      resolve(from, key, kind);
      cached = grades.computeIfAbsent(key, unused -> UNKNOWN);
    }
    if (cached == UNKNOWN) return null;
    return from.getIdFromPos() == key.low ? cached : cached.reversed();
  }

  boolean unknownApproach(OsmLink link, OsmNode startPortal, OsmNode endPortal, short fromHeight, short toHeight,
      int lon1, int lat1, int lon2, int lat2) {
    if (startPortal == null && endPortal == null) return false;
    if (fromHeight != Short.MIN_VALUE && toHeight != Short.MIN_VALUE) {
      double rise = Math.abs(toHeight - fromHeight) / 4.0;
      if (rise <= ELEVATION_NOISE_METRES || rise <= MAX_PORTAL_GRADE * CheapRuler.distance(lon1, lat1, lon2, lat2)) return false;
    }
    return linkKind(link) == ROAD && (atPortal(startPortal) || atPortal(endPortal));
  }

  private int linkKind(OsmLink link) {
    if (mainKinds.size() >= MAX_CACHED_LINKS) mainKinds.clear();
    return mainKinds.computeIfAbsent(link.descriptionBitmap, this::kind);
  }

  private boolean atPortal(OsmNode node) {
    if (node == null) return false;
    if (portals.size() >= MAX_CACHED_LINKS) portals.clear();
    return portals.computeIfAbsent(node.getIdFromPos(), this::readPortal);
  }

  private boolean readPortal(long id) {
    OsmNodesMap pending = new OsmNodesMap();
    OsmNode point = readNode(id, pending);
    if (point == null) return false;
    int bridges = 0, tunnels = 0;
    boolean road = false;
    for (OsmLink link = point.firstlink; link != null; link = link.getNext(point)) {
      if (link.descriptionBitmap == null && !reader.readStructureNode(link.getTarget(point), pending)) return false;
      int kind = kind(link.descriptionBitmap);
      if (kind == BRIDGE) bridges++;
      else if (kind == TUNNEL) tunnels++;
      else if (kind == ROAD) road = true;
    }
    // A road linked inside a continuous tunnel sees two tunnel links, not an entrance.
    return road && (bridges == 1 || tunnels == 1);
  }

  private OsmNode readNode(long id, OsmNodesMap pending) {
    if (reader == null) reader = NodesCache.structureView(segments, tags, forceSecondaryData);
    OsmNode node = new OsmNode(id);
    node.setHollow();
    pending.put(node);
    return reader.readStructureNode(node, pending) ? node : null;
  }

  private int lookupValue(String key, int index, String value) {
    if (index < 0) return -1;
    tags.addLookupValue(key, value, lookup);
    return lookup[index];
  }

  private int kind(byte[] description) {
    if (description == null) return NON_ROAD;
    tags.decode(lookup, false, description);
    if (route >= 0 && lookup[route] == ferry) return NON_ROAD;
    if (tunnel >= 0 && lookup[tunnel] > 1 && lookup[tunnel] != noTunnel && lookup[tunnel] != culvert) return TUNNEL;
    if (bridge >= 0 && lookup[bridge] > 1 && lookup[bridge] != noBridge) return BRIDGE;
    return highway >= 0 && lookup[highway] > 0 ? ROAD : NON_ROAD;
  }

  private void resolve(OsmNode from, Edge key, int kind) {
    OsmNodesMap pending = new OsmNodesMap();
    OsmNode start = readNode(from.getIdFromPos(), pending);
    if (start == null) return;
    OsmLink seed = null;
    for (OsmLink link = start.firstlink; link != null; link = link.getNext(start)) {
      OsmNode next = link.getTarget(start);
      long nextId = next.getIdFromPos();
      if (nextId != key.low && nextId != key.high) continue;
      if (!reader.readStructureNode(next, pending) || kind != kind(link.descriptionBitmap) || !key.equals(edge(start, next, link, kind))) continue;
      if (seed != null) return;
      seed = link;
    }
    if (seed == null) return;
    OsmNode next = seed.getTarget(start);
    Set<Long> visited = new HashSet<>();
    visited.add(start.getIdFromPos());
    visited.add(next.getIdFromPos());
    List<Step> left = new ArrayList<>(), right = new ArrayList<>();
    Short startElevation = walk(start, seed, kind, pending, visited, left);
    Short endElevation = walk(next, seed, kind, pending, visited, right);
    if (startElevation == null || endElevation == null) {
      for (Step step : left) grades.put(step.edge, UNKNOWN);
      for (Step step : right) grades.put(step.edge, UNKNOWN);
      return;
    }

    List<Step> span = new ArrayList<>(left.size() + right.size() + 1);
    for (int i = left.size() - 1; i >= 0; i--) {
      Step step = left.get(i);
      span.add(new Step(step.edge, !step.forward, step.length));
    }
    span.add(step(start, next, seed, kind));
    span.addAll(right);
    int length = span.stream().mapToInt(Step::length).sum();
    double grade = (endElevation - startElevation) / (4.0 * length);
    double elevation = startElevation / 4.0;
    for (Step step : span) {
      Leg leg = new Leg(elevation, grade, step.length);
      grades.put(step.edge, step.forward ? leg : leg.reversed());
      elevation += step.length * grade;
    }
  }

  private Short walk(OsmNode node, OsmLink previous, int kind, OsmNodesMap pending, Set<Long> visited, List<Step> steps) {
    while (visited.size() <= MAX_STRUCTURE_LINKS) {
      OsmLink continuation = null;
      boolean connectsToRoad = false;
      for (OsmLink other = node.firstlink; other != null; other = other.getNext(node)) {
        if (other == previous) continue;
        if (other.descriptionBitmap == null && !reader.readStructureNode(other.getTarget(node), pending)) return null;
        int otherKind = kind(other.descriptionBitmap);
        if (otherKind == kind) {
          if (continuation != null) return null;
          continuation = other;
        } else if (otherKind != NON_ROAD) {
          connectsToRoad = true;
        }
      }
      // A side road can connect at an interior node of a mapped tunnel or bridge.
      // Its presence alone does not establish a portal in the continuous structure.
      if (continuation == null) return connectsToRoad && node.selev != Short.MIN_VALUE ? node.selev : null;
      OsmNode next = continuation.getTarget(node);
      if (!visited.add(next.getIdFromPos()) || !reader.readStructureNode(next, pending)) return null;
      steps.add(step(node, next, continuation, kind));
      node = next;
      previous = continuation;
    }
    return null;
  }

  private Step step(OsmNode from, OsmNode to, OsmLink link, int kind) {
    int lon = from.ilon, lat = from.ilat, length = 0;
    if (link.geometry != null) {
      for (OsmTransferNode point = geometry.decodeGeometry(link.geometry, from, to, link.isReverse(from)); point != null; point = point.next) {
        length += distance(lon, lat, point.ilon, point.ilat);
        lon = point.ilon;
        lat = point.ilat;
      }
    }
    Edge key = edge(from, to, link, kind);
    return new Step(key, from.getIdFromPos() == key.low, length + distance(lon, lat, to.ilon, to.ilat));
  }

  private static Edge edge(OsmNode from, OsmNode to, OsmLink link, int kind) {
    long a = from.getIdFromPos(), b = to.getIdFromPos();
    return new Edge(Math.min(a, b), Math.max(a, b), kind, link.geometry);
  }

  static double fraction(int lon1, int lat1, int lon2, int lat2, int lon, int lat) {
    double length = CheapRuler.distance(lon1, lat1, lon2, lat2);
    return length == 0 ? 0 : Math.min(1, CheapRuler.distance(lon1, lat1, lon, lat) / length);
  }

  static int distance(int lon1, int lat1, int lon2, int lat2) {
    return (int) Math.max(1, Math.round(CheapRuler.distance(lon1, lat1, lon2, lat2)));
  }

  @Override public void close() {
    if (reader != null) reader.close();
  }
}
