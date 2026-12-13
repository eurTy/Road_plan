import btools.mapcreator.ElevationRaster;
import btools.mapcreator.ElevationRasterCoder;
import btools.mapcreator.OsmFastCutter;
import btools.mapcreator.PosUnifier;
import btools.mapcreator.WayLinker;
import btools.router.OsmNodeNamed;
import btools.router.OsmTrack;
import btools.router.RoutingContext;
import btools.router.RoutingEngine;
import com.google.protobuf.ByteString;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.openstreetmap.osmosis.osmbinary.Osmformat;
import org.openstreetmap.osmosis.osmbinary.file.BlockOutputStream;
import org.openstreetmap.osmosis.osmbinary.file.FileBlock;

// Standalone fixture for the official BRouter 1.7.10 map compiler and RouterEngine.
// Run `structures <scratch-dir> <official-profiles-dir>` with the patched launcher
// classes ahead of the official JARs. `verify-structures` reuses the generated RD5.
class BRouterProfileCorridors {
  private static final double BRANCH_METERS = 1800;
  private static final String PRIMARY = "highway=primary surface=asphalt maxspeed=40";
  private static final String SECONDARY = "highway=secondary surface=asphalt maxspeed=40";
  private static final String TERTIARY = "highway=tertiary surface=asphalt maxspeed=30";
  private static final String FAST_PRIMARY = "highway=primary surface=asphalt maxspeed=80";
  private static final String PRIMARY_TRACK = "highway=trunk bridge=yes cycleway:right=track surface=asphalt";
  private static final String CYCLEWAY = "highway=cycleway surface=asphalt";
  private static final List<String> STRUCTURES = List.of("tunnel", "bridge");
  private static final List<Corridor> CROSSINGS = List.of(
    new Corridor("water", "route=ferry bicycle=yes", PRIMARY + " bridge=yes bicycle=yes", 1.04),
    new Corridor("mountain", PRIMARY + " tunnel=yes bicycle=yes", PRIMARY, 1.04),
    new Corridor("blocked-water", "route=ferry bicycle=no", PRIMARY + " bridge=yes bicycle=yes", 1.04),
    new Corridor("blocked-mountain", PRIMARY + " tunnel=yes bicycle=no", PRIMARY, 1.04)
  );
  private static final int STRUCTURE_RISE = 60;
  private static final String UNKNOWN_PORTAL_GRADE = "roadplan:portal_grade_unknown=1";
  private static final int JITTER_PORTAL = 2100;
  private static final int JITTER_SAMPLE = 2195;
  private static final int JITTER_SAMPLE_NORTH = -12;

  record Corridor(String name, String direct, String detour, double ratio, String restriction) {
    Corridor(String name, String direct, String detour, double ratio) {
      this(name, direct, detour, ratio, "");
    }
  }

  private static final List<Corridor> CORRIDORS = List.of(
    new Corridor("road-class", FAST_PRIMARY, TERTIARY, 1.12),
    new Corridor("protected-cycleway", FAST_PRIMARY, CYCLEWAY, 1.30),
    new Corridor("painted-bike-lane", "highway=primary surface=asphalt maxspeed=80 cycleway:right=lane", TERTIARY, 1.08),
    new Corridor("shared-lane-with-traffic", FAST_PRIMARY + " cycleway=shared_lane", TERTIARY, 1.12),
    new Corridor("rough-vs-paved", "highway=primary surface=gravel maxspeed=40", SECONDARY, 1.15),
    new Corridor("compacted-vs-paved", "highway=primary surface=compacted maxspeed=40", SECONDARY, 1.27),
    new Corridor("residential-vs-fast", FAST_PRIMARY, "highway=residential surface=asphalt maxspeed=30", 1.02),
    new Corridor("bicycle-access-override", PRIMARY + " access=no bicycle=yes", TERTIARY, 1.24),
    new Corridor("bicycle-prohibited-with-track", PRIMARY_TRACK + " bicycle=no", TERTIARY, 1.35),
    new Corridor("trunk-tunnel-with-sidewalk", "highway=trunk tunnel=yes sidewalk=both foot=yes oneway=yes", PRIMARY, 1.35),
    new Corridor("trunk-bridge-mixed-traffic", "highway=trunk bridge=yes lanes=3 maxspeed=80 oneway=yes", PRIMARY, 1.35),
    new Corridor("trunk-bridge-with-bike-track", PRIMARY_TRACK, TERTIARY, 1.35),
    new Corridor("negative-oneway-exempt", PRIMARY + " oneway=-1 oneway:bicycle=no", SECONDARY, 1.25),
    new Corridor("secondary-against-oneway", SECONDARY + " oneway=-1", SECONDARY, 1.38),
    new Corridor("ferry-vs-motorway", "route=ferry bicycle=yes", "highway=motorway", 1.15),
    new Corridor("unknown-surface", "highway=unclassified", "highway=track surface=paved", 1.25),
    new Corridor("turn-restriction", PRIMARY, TERTIARY, 1.22, "restriction"),
    new Corridor("turn-except-bicycle", PRIMARY, TERTIARY, 1.22, "except-bicycle"),
    new Corridor("no-legal-path", "highway=motorway", PRIMARY + " bicycle=no", 1.24),
    new Corridor("ridge", PRIMARY, PRIMARY, 1.29)
  );

  record Position(double lon, double lat) {}

  private static Position position(int index, double east, double north) {
    double lat = 49.62 + (index / 4) * .041;
    double lon = 8.39 + (index % 4) * .046;
    return new Position(lon + east / (111320 * Math.cos(Math.toRadians(lat))), lat + north / 111132);
  }

  private static final class Fixture {
    final Map<String, Integer> strings = new LinkedHashMap<>(Map.of("", 0));
    final Osmformat.DenseNodes.Builder nodes = Osmformat.DenseNodes.newBuilder();
    final Osmformat.PrimitiveGroup.Builder ways = Osmformat.PrimitiveGroup.newBuilder();
    final Osmformat.PrimitiveGroup.Builder relations = Osmformat.PrimitiveGroup.newBuilder();
    long nodeId = 0;
    long wayId = 10000;
    long relationId = 20000;
    long prevLat = 0;
    long prevLon = 0;

    int text(String value) {
      return strings.computeIfAbsent(value, ignored -> strings.size());
    }

    long node(Position p) {
      long latitude = Math.round(p.lat * 1e7);
      long longitude = Math.round(p.lon * 1e7);
      nodes.addId(1).addLat(latitude - prevLat).addLon(longitude - prevLon).addKeysVals(0);
      prevLat = latitude;
      prevLon = longitude;
      return ++nodeId;
    }

    long way(String tags, long... refs) {
      var way = Osmformat.Way.newBuilder().setId(++wayId);
      for (String tag : tags.split(" ")) {
        String[] pair = tag.split("=", 2);
        way.addKeys(text(pair[0])).addVals(text(pair[1]));
      }
      long previous = 0;
      for (long ref : refs) {
        way.addRefs(ref - previous);
        previous = ref;
      }
      ways.addWays(way);
      return wayId;
    }

    void turnRestriction(long from, long via, long to, boolean exemptBicycles) {
      var relation = Osmformat.Relation.newBuilder().setId(++relationId)
        .addKeys(text("type")).addVals(text("restriction"))
        .addKeys(text("restriction")).addVals(text("no_straight_on"))
        .addRolesSid(text("from")).addMemids(from).addTypes(Osmformat.Relation.MemberType.WAY)
        .addRolesSid(text("via")).addMemids(via - from).addTypes(Osmformat.Relation.MemberType.NODE)
        .addRolesSid(text("to")).addMemids(to - via).addTypes(Osmformat.Relation.MemberType.WAY);
      if (exemptBicycles) relation.addKeys(text("except")).addVals(text("bicycle"));
      relations.addRelations(relation);
    }

    void write(Path pbf) throws Exception {
      var header = Osmformat.HeaderBlock.newBuilder()
        .addRequiredFeatures("OsmSchema-V0.6").addRequiredFeatures("DenseNodes").build();
      var table = Osmformat.StringTable.newBuilder();
      for (var value : strings.keySet()) table.addS(ByteString.copyFromUtf8(value));
      var data = Osmformat.PrimitiveBlock.newBuilder().setStringtable(table)
        .addPrimitivegroup(Osmformat.PrimitiveGroup.newBuilder().setDense(nodes))
        .addPrimitivegroup(ways).addPrimitivegroup(relations).build();
      try (var output = Files.newOutputStream(pbf)) {
        var stream = new BlockOutputStream(output);
        stream.write(FileBlock.newInstance("OSMHeader", header.toByteString(), null));
        stream.write(FileBlock.newInstance("OSMData", data.toByteString(), null));
        stream.flush();
      }
    }
  }

  private static void buildFixture(Path directory) throws Exception {
    var fixture = new Fixture();
    int crossingStart = CORRIDORS.size() + STRUCTURES.size() + 2;
    var crossingPoints = new ArrayList<String>();
    for (int i = 0; i < CORRIDORS.size() + CROSSINGS.size(); i++) {
      boolean crossing = i >= CORRIDORS.size();
      int index = crossing ? crossingStart + i - CORRIDORS.size() : i;
      var corridor = crossing ? CROSSINGS.get(i - CORRIDORS.size()) : CORRIDORS.get(i);
      if (crossing) {
        var a = position(index, 12, 0);
        var b = position(index, BRANCH_METERS + 348, 0);
        crossingPoints.add(String.format("%s\t%.6f,%.6f|%.6f,%.6f", corridor.name, a.lon, a.lat, b.lon, b.lat));
      }
      var start = fixture.node(position(index, 0, 0));
      var fork = fixture.node(position(index, 180, 0));
      var middle = fixture.node(position(index, 180 + BRANCH_METERS / 2, 0));
      var height = BRANCH_METERS / 2 * Math.sqrt(corridor.ratio * corridor.ratio - 1);
      var detour = fixture.node(position(index, 180 + BRANCH_METERS / 2, height));
      var join = fixture.node(position(index, 180 + BRANCH_METERS, 0));
      var finish = fixture.node(position(index, 360 + BRANCH_METERS, 0));
      var entry = fixture.way(PRIMARY, start, fork);
      var direct = fixture.way(corridor.direct, fork, middle, join);
      fixture.way(corridor.detour, fork, detour, join);
      fixture.way(PRIMARY, join, finish);
      if (!corridor.restriction.isEmpty()) {
        fixture.turnRestriction(entry, fork, direct, corridor.restriction.equals("except-bicycle"));
      }
    }
    Files.write(directory.resolve("crossings.tsv"), crossingPoints);
    for (int i = 0; i <= STRUCTURES.size(); i++) {
      int index = CORRIDORS.size() + i;
      boolean sideRoad = i == STRUCTURES.size();
      String tag = " " + (sideRoad ? "tunnel" : STRUCTURES.get(i)) + "=yes";
      long start = fixture.node(position(index, 0, 0));
      long westPortal = fixture.node(position(index, 180, 0));
      long westInterior = fixture.node(position(index, 210, 0));
      long linkBoundary = fixture.node(position(index, 1080, 0));
      long eastInterior = fixture.node(position(index, 1950, 0));
      long eastPortal = fixture.node(position(index, 1980, 0));
      long end = fixture.node(position(index, 2160, 0));
      long detourWest = fixture.node(position(index, 630, 400));
      long detourMiddle = fixture.node(position(index, 1080, 520));
      long detourEast = fixture.node(position(index, 1530, 400));
      fixture.way(PRIMARY, start, westPortal);
      fixture.way(PRIMARY + tag, westPortal, westInterior, linkBoundary);
      fixture.way(SECONDARY + tag, linkBoundary, eastInterior, eastPortal);
      fixture.way(PRIMARY, eastPortal, end);
      fixture.way(PRIMARY, westPortal, detourWest, detourMiddle, detourEast, eastPortal);
      if (sideRoad) fixture.way(TERTIARY, linkBoundary, fixture.node(position(index, 1080, -230)));
    }
    int jitterIndex = CORRIDORS.size() + STRUCTURES.size() + 1;
    var start = fixture.node(position(jitterIndex, 0, 0));
    var fork = fixture.node(position(jitterIndex, 180, 0));
    var westPortal = fixture.node(position(jitterIndex, 300, 0));
    var middle = fixture.node(position(jitterIndex, 1200, 0));
    var eastPortal = fixture.node(position(jitterIndex, JITTER_PORTAL, 0));
    var spike = fixture.node(position(jitterIndex, JITTER_SAMPLE, JITTER_SAMPLE_NORTH));
    var join = fixture.node(position(jitterIndex, 2400, 0));
    var finish = fixture.node(position(jitterIndex, 2560, 0));
    var detour = fixture.node(position(jitterIndex, 1260, 700));
    fixture.way(PRIMARY, start, fork, westPortal);
    fixture.way(PRIMARY + " tunnel=yes", westPortal, middle, eastPortal);
    fixture.way(PRIMARY, eastPortal, spike, join, finish);
    fixture.way(SECONDARY, fork, detour, join);
    fixture.write(directory.resolve("corridors.pbf"));

    var ridge = position(CORRIDORS.size() - 1, 180 + BRANCH_METERS / 2, 0);
    var mountain = position(crossingStart + 1, 1080, 260);
    var jitterStart = position(jitterIndex, 0, 0);
    var jitterEntrance = position(jitterIndex, 300, 0);
    var jitterExit = position(jitterIndex, JITTER_PORTAL, 0);
    var jitterFinish = position(jitterIndex, 2560, 0);
    var jitterStep = position(jitterIndex, 2130, 0);
    var raster = new ElevationRaster();
    raster.ncols = 331;
    raster.nrows = 441;
    raster.xllcorner = 8.37;
    raster.yllcorner = 49.60;
    raster.cellsize = .00065;
    raster.eval_array = new short[raster.ncols * raster.nrows];
    for (int row = 0; row < raster.nrows; row++) {
      double lat = raster.yllcorner + (raster.nrows - 1 - row) * raster.cellsize;
      for (int col = 0; col < raster.ncols; col++) {
        double lon = raster.xllcorner + col * raster.cellsize;
        double elevation = 100 + 40 * Math.exp(-Math.pow((lon - ridge.lon) / .0044, 2) - Math.pow((lat - ridge.lat) / .0025, 2));
        elevation += 20 * Math.exp(-Math.pow((lon - mountain.lon) / .003, 2) - Math.pow((lat - mountain.lat) / .001, 2));
        for (int i = 0; i <= STRUCTURES.size(); i++) {
          int index = CORRIDORS.size() + i;
          var portal = position(index, 180, 0);
          double exit = position(index, 1980, 0).lon;
          if (Math.abs(lat - portal.lat) < .015 && lon >= portal.lon - .006 && lon <= exit + .006) {
            double fraction = Math.max(0, Math.min(1, (lon - portal.lon) / (exit - portal.lon)));
            // A mapped side road exposes the terrain above this tunnel's centre.
            if (i == STRUCTURES.size()) fraction = 1 - Math.abs(1 - 2 * fraction);
            elevation = 100 + STRUCTURE_RISE * fraction;
          }
        }
        if (Math.abs(lat - jitterStart.lat) < .015 && lon >= jitterStart.lon - .003 && lon <= jitterFinish.lon + .003) {
          double rise = (lon - jitterEntrance.lon) / (jitterExit.lon - jitterEntrance.lon);
          elevation = 100 + STRUCTURE_RISE * Math.max(0, Math.min(1, rise));
          if (lat > jitterStart.lat + .002) {
            double detourRise = (lon - jitterStart.lon) / (jitterFinish.lon - jitterStart.lon);
            elevation = 100 + 125 * Math.max(0, Math.min(1, detourRise));
          } else if (lon >= jitterStep.lon) {
            elevation += 65;
          }
        }
        raster.eval_array[row * raster.ncols + col] = (short) Math.round(elevation);
      }
    }
    try (var output = Files.newOutputStream(Files.createDirectories(directory.resolve("dem")).resolve("srtm_38_03.bef"))) {
      new ElevationRasterCoder().encodeRaster(raster, output);
    }
  }

  private static OsmNodeNamed endpoint(Position point, String name) {
    var node = new OsmNodeNamed();
    node.ilon = 180000000 + (int) Math.round(point.lon * 1e6);
    node.ilat = 90000000 + (int) Math.round(point.lat * 1e6);
    node.name = name;
    return node;
  }

  private static Map<String, Path> profiles(Path working, Path official, Path current, Path old) throws Exception {
    var profiles = new LinkedHashMap<String, Path>();
    Files.copy(official.resolve("lookups.dat"), working.resolve("lookups.dat"), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    for (String version : List.of("old", "current")) {
      for (String mode : List.of("frontage-first", "main-road")) {
        var profile = (version.equals("current") ? current : old).resolve("cycling-" + mode + ".brf");
        String id = version + "/" + mode;
        Path target = working.resolve(id.replace('/', '-') + ".brf");
        Files.writeString(target, Files.readString(profile));
        profiles.put(id, target);
      }
    }
    profiles.put("upstream/trekking", official.resolve("trekking.brf"));
    profiles.put("upstream/fastbike", official.resolve("fastbike.brf"));
    return profiles;
  }

  private static String expectedBranch(String scenario, String profile) {
    boolean frontage = profile.endsWith("/frontage-first");
    return switch (scenario) {
      case "road-class", "protected-cycleway", "painted-bike-lane", "shared-lane-with-traffic", "residential-vs-fast",
           "trunk-tunnel-with-sidewalk", "trunk-bridge-mixed-traffic", "rough-vs-paved" ->
        frontage ? "detour" : "direct";
      case "bicycle-prohibited-with-track", "secondary-against-oneway", "turn-restriction" -> "detour";
      case "bicycle-access-override", "trunk-bridge-with-bike-track", "negative-oneway-exempt",
           "ferry-vs-motorway", "turn-except-bicycle" -> "direct";
      case "ridge" -> !frontage ? "direct" : "detour";
      case "no-legal-path" -> "no-route";
      default -> null;
    };
  }

  private static void routeMatrix(Path working, Path official, Path current, Path old) throws Exception {
    var profiles = profiles(working, official, current, old);
    var segmentDir = working.resolve("segments").toFile();
    System.out.println("CASE|PROFILE|BRANCH|LENGTH_M|ASCENT_M|COST|ERROR");
    for (int i = 0; i < CORRIDORS.size(); i++) {
      var start = position(i, 12, 0);
      var finish = position(i, BRANCH_METERS + 348, 0);
      for (var entry : profiles.entrySet()) {
        var context = new RoutingContext();
        context.localFunction = entry.getValue().toString();
        var points = new ArrayList<>(List.of(endpoint(start, "from"), endpoint(finish, "to")));
        var engine = new RoutingEngine(null, null, segmentDir, points, context);
        engine.doRun(5000);
        var track = engine.getFoundTrack();
        String scenario = CORRIDORS.get(i).name;
        if (track == null || track.nodes.size() < 2 || engine.getErrorMessage() != null) {
          System.out.printf("%s|%s|no-route||||%s%n", scenario, entry.getKey(), engine.getErrorMessage());
          if (entry.getKey().startsWith("current/") && !scenario.equals("no-legal-path")) {
            throw new IllegalStateException("No route for " + scenario + ": " + entry.getKey());
          }
          continue;
        }
        if (track.nodes.get(0).calcDistance(points.get(0)) > 250 ||
            track.nodes.get(track.nodes.size() - 1).calcDistance(points.get(1)) > 250) {
          System.out.printf("%s|%s|incomplete|%d|%d|%d|endpoint outside snap radius%n",
            scenario, entry.getKey(), track.distance, track.ascend, track.cost);
          if (entry.getKey().startsWith("current/") && !scenario.equals("no-legal-path")) {
            throw new IllegalStateException("Incomplete route for " + scenario + ": " + entry.getKey());
          }
          continue;
        }
        int threshold = (int) Math.round((90 + start.lat + .00024) * 1e6);
        String branch = track.nodes.stream().anyMatch(node -> node.getILat() > threshold) ? "detour" : "direct";
        System.out.printf("%s|%s|%s|%d|%d|%d|%n",
          scenario, entry.getKey(), branch, track.distance, track.ascend, track.cost);
        String expected = expectedBranch(scenario, entry.getKey());
        if (entry.getKey().startsWith("current/") && expected != null && !expected.equals(branch)) {
          throw new IllegalStateException(scenario + ": " + entry.getKey() + " expected " + expected + ", got " + branch);
        }
        if (entry.getKey().equals("current/main-road") && track.cost != track.distance) {
          throw new IllegalStateException(scenario + ": main-road cost " + track.cost + " differs from length " + track.distance);
        }
      }
    }
  }

  private static void buildStructureSegments(Path working, Path official) throws Exception {
    buildFixture(working);
    var lookups = official.resolve("lookups.dat").toFile();
    var profile = official.resolve("trekking.brf").toFile();
    var nodes = Files.createDirectories(working.resolve("nodetiles")).toFile();
    var ways = Files.createDirectories(working.resolve("waytiles")).toFile();
    var tileNodes = Files.createDirectories(working.resolve("nodes55")).toFile();
    var tileWays = Files.createDirectories(working.resolve("waytiles55")).toFile();
    var unified = Files.createDirectories(working.resolve("unodes55")).toFile();
    var segments = Files.createDirectories(working.resolve("segments")).toFile();
    var borderIds = working.resolve("bordernids.dat").toFile();
    var borderNodes = working.resolve("bordernodes.dat").toFile();
    var relations = working.resolve("relations.dat").toFile();
    var restrictions = working.resolve("restrictions.dat").toFile();
    System.setProperty("avoidMapPolling", "true");
    OsmFastCutter.doCut(lookups, nodes, ways, tileNodes, tileWays, borderIds, relations,
      restrictions, profile, profile, profile, working.resolve("corridors.pbf").toFile(), null);
    var emptyDem = Files.createDirectories(working.resolve("dem-empty"));
    new PosUnifier().process(tileNodes, unified, borderIds, borderNodes, emptyDem.toString(), working.resolve("dem").toString());
    new WayLinker().process(unified, tileWays, borderNodes, restrictions, lookups, profile, segments, "rd5");
  }

  private static void verifyStructures(Path working, Path official) throws Exception {
    Files.copy(official.resolve("lookups.dat"), working.resolve("lookups.dat"), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    Path steepOnly = working.resolve("structures-steep-only.brf");
    Path allClimbs = working.resolve("structures-all-climbs.brf");
    Path portalJitter = working.resolve("structures-portal-jitter.brf");
    String profile = """
      ---context:global
      assign validForBikes = true
      assign uphillcost = %d
      assign uphillcutoff = %d
      assign downhillcost = %d
      assign downhillcutoff = %d
      assign elevationpenaltybuffer = 0
      assign elevationmaxbuffer = 0
      assign elevationbufferreduce = 10
      ---context:way
      assign costfactor = if highway= then 10000 else 1
      ---context:node
      assign initialcost = 0
      """;
    Files.writeString(steepOnly, profile.formatted(120, 4, 0, 0));
    Files.writeString(allClimbs, profile.formatted(4, 0, 0, 0));
    Files.writeString(portalJitter, profile.formatted(120, 10, 120, 10));
    var segmentDir = working.resolve("segments").toFile();
    for (int i = 0; i < STRUCTURES.size(); i++) {
      String kind = STRUCTURES.get(i);
      int index = CORRIDORS.size() + i;
      var west = position(index, 12, 0);
      var east = position(index, 2148, 0);
      int latitudeThreshold = (int) Math.round((90 + west.lat + .00024) * 1e6);
      for (Path brf : List.of(steepOnly, allClimbs)) {
        for (boolean reverse : List.of(false, true)) {
          var points = new ArrayList<>(List.of(endpoint(reverse ? east : west, "from"), endpoint(reverse ? west : east, "to")));
          String label = kind + "/" + brf.getFileName() + "/" + (reverse ? "descending" : "ascending");
          var track = structureRoute(segmentDir, brf, points, label);
          boolean detour = track.nodes.stream().anyMatch(node -> node.getILat() > latitudeThreshold);
          int elevationCost = 0;
          int westLinkCost = 0;
          int eastLinkCost = 0;
          for (String message : track.aggregateMessages()) {
            String[] fields = message.split("\\t");
            if (fields[9].contains(UNKNOWN_PORTAL_GRADE)) {
              throw new IllegalStateException(label + ": ordinary portal approach was incorrectly marked unknown");
            }
            int cost = Integer.parseInt(fields[5]);
            elevationCost += cost;
            if (fields[9].contains(kind + "=yes")) {
              if (fields[9].contains("highway=primary")) westLinkCost += cost;
              if (fields[9].contains("highway=secondary")) eastLinkCost += cost;
            }
          }
          System.out.printf("%s|%s|length=%d|cost=%d|native elevation cost=%d%n",
            label, detour ? "detour" : "direct", track.distance, track.cost, elevationCost);
          if (detour || track.nodes.get(0).calcDistance(points.get(0)) > 15 ||
              track.nodes.get(track.nodes.size() - 1).calcDistance(points.get(1)) > 15) {
            throw new IllegalStateException(label + ": expected complete direct structure route");
          }
          if (reverse || brf.equals(steepOnly)) {
            if (elevationCost > 10) throw new IllegalStateException(label + ": unexpected slope penalty " + elevationCost);
          } else if (westLinkCost < 105 || westLinkCost > 130 || eastLinkCost < 105 || eastLinkCost > 130) {
            throw new IllegalStateException(label + ": expected the climb cost across both links, got " + westLinkCost + "/" + eastLinkCost);
          }
          double westPortal = position(index, 180, 0).lon;
          double eastPortal = position(index, 1980, 0).lon;
          int interior = 0;
          for (var node : track.nodes) {
            double lon = (node.getILon() - 180000000) / 1e6;
            double fraction = (lon - westPortal) / (eastPortal - westPortal);
            if (fraction <= .01 || fraction >= .99) continue;
            interior++;
            double expected = 100 + STRUCTURE_RISE * fraction;
            if (Math.abs(node.getSElev() / 4.0 - expected) > 1.5) {
              throw new IllegalStateException(label + ": bad structure elevation " + node.getSElev() / 4.0 + " near " + lon);
            }
          }
          if (interior == 0) throw new IllegalStateException(label + ": missing structure interior geometry");
        }
      }
      verifyClippedStructure(segmentDir, allClimbs, index, kind);
    }
    verifyStructurePastSideRoad(segmentDir, allClimbs, CORRIDORS.size() + STRUCTURES.size());
    verifyPortalJitter(segmentDir, portalJitter, CORRIDORS.size() + STRUCTURES.size() + 1);
  }

  private static OsmTrack structureRoute(File segmentDir, Path brf, List<OsmNodeNamed> points, String label) {
    var context = new RoutingContext();
    context.localFunction = brf.toString();
    var engine = new RoutingEngine(null, null, segmentDir, points, context);
    engine.quite = true;
    engine.doRun(5000);
    var track = engine.getFoundTrack();
    if (track == null || track.nodes.size() < 2 || engine.getErrorMessage() != null) {
      throw new IllegalStateException(label + ": " + engine.getErrorMessage());
    }
    return track;
  }

  private static double structureGrade(String tags) {
    String prefix = "roadplan:structure_grade=";
    for (String tag : tags.split(" ")) {
      if (!tag.startsWith(prefix)) continue;
      double grade = Double.parseDouble(tag.substring(prefix.length()));
      if (Double.isFinite(grade)) return grade;
    }
    throw new IllegalStateException("Missing structure grade in " + tags);
  }

  private static void verifyClippedStructure(File segmentDir, Path brf, int index, String kind) {
    var west = endpoint(position(index, 400, 0), "west");
    var east = endpoint(position(index, 700, 0), "east");
    String label = kind + "/clipped";
    var ascent = structureRoute(segmentDir, brf, new ArrayList<>(List.of(west, east)), label + "/ascending");
    var descent = structureRoute(segmentDir, brf, new ArrayList<>(List.of(east, west)), label + "/descending");
    for (var track : List.of(ascent, descent)) {
      boolean ascending = track == ascent;
      var last = track.nodes.get(track.nodes.size() - 1);
      var messages = track.aggregateMessages();
      String[] end = messages.get(messages.size() - 1).split("\\t");
      double grade = structureGrade(end[9]);
      int penalty = track.cost - track.distance;
      if (Math.abs(track.distance - 300) > 3 || (ascending ? penalty < 35 || penalty > 44 : Math.abs(penalty) > 3) ||
          Math.abs((ascending ? grade : -grade) - 1.0 / 30) > .003 || !end[9].contains(kind + "=yes") ||
          last.getILon() != 180000000 + Integer.parseInt(end[0]) || last.getILat() != 90000000 + Integer.parseInt(end[1]) ||
          last.getSElev() / 4 != Integer.parseInt(end[2])) {
        throw new IllegalStateException(label + ": mismatched clipped endpoint or native cost " + messages.get(messages.size() - 1));
      }
      System.out.printf("%s/%s|length=%d|cost=%d|grade=%.5f%%%n", label, ascending ? "ascending" : "descending",
        track.distance, track.cost, grade * 100);
    }
    var from = ascent.nodes.get(0);
    var to = ascent.nodes.get(ascent.nodes.size() - 1);
    var reverseTo = descent.nodes.get(descent.nodes.size() - 1);
    var reverseFrom = descent.nodes.get(0);
    if (from.calcDistance(reverseTo) > 1 || to.calcDistance(reverseFrom) > 1 ||
        from.getSElev() != reverseTo.getSElev() || to.getSElev() != reverseFrom.getSElev()) {
      throw new IllegalStateException(label + ": different elevations for the same snapped points");
    }
    System.out.printf("%s|elevations=%.2f/%.2f%n", label, from.getSElev() / 4.0, to.getSElev() / 4.0);
  }

  private static void verifyStructurePastSideRoad(File segmentDir, Path brf, int index) {
    String label = "tunnel/past-side-road";
    var points = new ArrayList<>(List.of(endpoint(position(index, 12, 0), "west"), endpoint(position(index, 2148, 0), "east")));
    var track = structureRoute(segmentDir, brf, points, label);
    var junction = endpoint(position(index, 1080, 0), "junction");
    boolean continuousElevation = track.nodes.stream().anyMatch(node -> node.calcDistance(junction) <= 1 &&
      Math.abs(node.getSElev() / 4.0 - 100) <= 1.5);
    var grades = track.aggregateMessages().stream().map(message -> message.split("\\t")[9])
      .filter(tags -> tags.contains("tunnel=yes")).map(BRouterProfileCorridors::structureGrade).toList();
    if (!continuousElevation || grades.size() != 2 || grades.stream().anyMatch(grade -> Math.abs(grade) > .003) ||
        Math.abs(track.cost - track.distance) > 10) {
      throw new IllegalStateException(label + ": side road split the tunnel grade, got " + grades);
    }
    System.out.printf("%s|length=%d|cost=%d|grades=%s%n", label, track.distance, track.cost, grades);
  }

  private static void verifyPortalJitter(File segmentDir, Path brf, int index) {
    var westPortal = endpoint(position(index, 300, 0), "west portal");
    var eastPortal = endpoint(position(index, JITTER_PORTAL, 0), "east portal");
    var spike = endpoint(position(index, JITTER_SAMPLE, JITTER_SAMPLE_NORTH), "nearby terrain sample");
    for (boolean reverse : List.of(false, true)) {
      String label = "tunnel/portal-jitter/" + (reverse ? "westbound" : "eastbound");
      var west = endpoint(position(index, 12, 0), "west");
      var east = endpoint(position(index, 2548, 0), "east");
      var track = structureRoute(segmentDir, brf, new ArrayList<>(List.of(reverse ? east : west, reverse ? west : east)), label);
      var rows = track.aggregateMessages().stream().map(message -> message.split("\\t")).toList();
      var gaps = rows.stream().filter(fields -> fields[9].contains(UNKNOWN_PORTAL_GRADE)).toList();
      var structure = rows.stream().filter(fields -> fields[9].contains("tunnel=yes")).toList();
      boolean anchoredWest = track.nodes.stream().anyMatch(node -> node.calcDistance(westPortal) <= 1 &&
        Math.abs(node.getSElev() / 4.0 - 100) <= 3);
      boolean anchoredEast = track.nodes.stream().anyMatch(node -> node.calcDistance(eastPortal) <= 1 &&
        Math.abs(node.getSElev() / 4.0 - 160) <= 3);
      int northLimit = west.getILat() + 100;
      if (!anchoredWest || !anchoredEast || structure.isEmpty() ||
          track.nodes.stream().anyMatch(node -> node.getILat() > northLimit) || Math.abs(track.cost - track.distance) > 10) {
        throw new IllegalStateException(label + ": expected direct tunnel with both known portals");
      }
      for (var fields : structure) {
        double grade = structureGrade(fields[9]);
        if (Math.abs((reverse ? -grade : grade) - 1.0 / 30) > .003) {
          throw new IllegalStateException(label + ": expected the true tunnel grade, got " + grade);
        }
      }
      var expectedGapEnd = reverse ? eastPortal : spike;
      if (gaps.size() != 1 || Integer.parseInt(gaps.get(0)[3]) < 90 || Integer.parseInt(gaps.get(0)[3]) > 100 ||
          Integer.parseInt(gaps.get(0)[5]) != 0 || gaps.get(0)[9].contains("tunnel=yes") ||
          !sameMessagePosition(gaps.get(0), expectedGapEnd.getILon(), expectedGapEnd.getILat())) {
        throw new IllegalStateException(label + ": expected one unscored ordinary geometry section ending at the correct node, got " +
          gaps.stream().map(fields -> String.join("|", fields)).toList());
      }
      int adjacentIndex = rows.indexOf(gaps.get(0)) + (reverse ? -1 : 1);
      if (adjacentIndex < 0 || adjacentIndex >= rows.size()) throw new IllegalStateException(label + ": missing healthy adjacent section");
      var adjacent = rows.get(adjacentIndex);
      if (!adjacent[9].contains("highway=primary") || adjacent[9].contains("tunnel=yes") ||
          adjacent[9].contains(UNKNOWN_PORTAL_GRADE) || Integer.parseInt(adjacent[3]) < 100) {
        throw new IllegalStateException(label + ": the next section of the same ordinary approach must keep its grade");
      }
      System.out.printf("%s|direct length=%d|cost=%d|unknown approach=%sm%n", label, track.distance, track.cost, gaps.get(0)[3]);

      // The clipped ride is too short to exceed the elevation-delta gate on its own.
      var clippedWest = endpoint(jitterApproachPoint(index, 2140), "west clip");
      var clippedEast = endpoint(jitterApproachPoint(index, 2142), "east clip");
      var clipped = structureRoute(segmentDir, brf,
        new ArrayList<>(List.of(reverse ? clippedEast : clippedWest, reverse ? clippedWest : clippedEast)), label + "/clipped");
      var clippedEnd = clipped.nodes.get(clipped.nodes.size() - 1);
      var clippedMessages = clipped.aggregateMessages();
      if (clippedMessages.isEmpty()) throw new IllegalStateException(label + ": clipped approach has no native messages");
      var last = clippedMessages.get(clippedMessages.size() - 1).split("\\t");
      if (Math.abs(clipped.distance - 2) > 1 || Math.abs(clipped.cost - clipped.distance) > 2 || !last[9].contains(UNKNOWN_PORTAL_GRADE) ||
          !sameMessagePosition(last, clippedEnd.getILon(), clippedEnd.getILat())) {
        throw new IllegalStateException(label + ": clipped approach must retain the full section's unknown grade and match the endpoint");
      }
      System.out.printf("%s/clipped|length=%d|cost=%d|unknown=1%n", label, clipped.distance, clipped.cost);
    }
  }

  private static boolean sameMessagePosition(String[] fields, int lon, int lat) {
    return lon == 180000000 + Integer.parseInt(fields[0]) && lat == 90000000 + Integer.parseInt(fields[1]);
  }

  private static Position jitterApproachPoint(int index, int east) {
    double fraction = (double) (east - JITTER_PORTAL) / (JITTER_SAMPLE - JITTER_PORTAL);
    return position(index, east, fraction * JITTER_SAMPLE_NORTH);
  }

  public static void main(String[] args) throws Exception {
    Locale.setDefault(Locale.ROOT);
    Path working = Path.of(args[1]);
    Files.createDirectories(working);
    if (args[0].equals("make")) buildFixture(working);
    else if (args[0].equals("structures")) {
      Path official = Path.of(args[2]);
      buildStructureSegments(working, official);
      verifyStructures(working, official);
    }
    else if (args[0].equals("verify-structures")) verifyStructures(working, Path.of(args[2]));
    else if (args[0].equals("verify-parameters")) {
      var hashes = new java.util.HashSet<Long>();
      for (var strategy : List.of("", "0", "2")) {
        for (var ferry : List.of("0", "10", "20")) {
          for (var tunnel : List.of("0", "100", "200")) {
            var context = new RoutingContext();
            context.keyValues = new LinkedHashMap<>();
            if (!strategy.isEmpty()) context.keyValues.put("roadplan_strategy", strategy);
            context.keyValues.put("roadplan_ferry_pref", ferry);
            context.keyValues.put("roadplan_tunnel_pref", tunnel);
            if (!hashes.add(context.getKeyValueChecksum())) throw new IllegalStateException("profile cache collision");
          }
        }
      }
      System.out.println("PASS " + hashes.size() + " native profile checksums");
    }
    else routeMatrix(working, Path.of(args[2]), Path.of(args[3]), Path.of(args[4]));
  }
}
