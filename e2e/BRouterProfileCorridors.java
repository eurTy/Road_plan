import btools.mapcreator.ElevationRaster;
import btools.mapcreator.ElevationRasterCoder;
import btools.router.OsmNodeNamed;
import btools.router.RoutingContext;
import btools.router.RoutingEngine;
import com.google.protobuf.ByteString;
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
class BRouterProfileCorridors {
  private static final double BRANCH_METERS = 1800;
  private static final String PRIMARY = "highway=primary surface=asphalt maxspeed=40";
  private static final String SECONDARY = "highway=secondary surface=asphalt maxspeed=40";
  private static final String TERTIARY = "highway=tertiary surface=asphalt maxspeed=30";
  private static final String FAST_PRIMARY = "highway=primary surface=asphalt maxspeed=80";
  private static final String PRIMARY_TRACK = "highway=trunk bridge=yes cycleway:right=track surface=asphalt";
  private static final String CYCLEWAY = "highway=cycleway surface=asphalt";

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
    for (int index = 0; index < CORRIDORS.size(); index++) {
      var corridor = CORRIDORS.get(index);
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
    fixture.write(directory.resolve("corridors.pbf"));

    var ridge = position(CORRIDORS.size() - 1, 180 + BRANCH_METERS / 2, 0);
    var raster = new ElevationRaster();
    raster.ncols = 331;
    raster.nrows = 331;
    raster.xllcorner = 8.37;
    raster.yllcorner = 49.60;
    raster.cellsize = .00065;
    raster.eval_array = new short[raster.ncols * raster.nrows];
    for (int row = 0; row < raster.nrows; row++) {
      double lat = raster.yllcorner + (raster.nrows - 1 - row) * raster.cellsize;
      for (int col = 0; col < raster.ncols; col++) {
        double lon = raster.xllcorner + col * raster.cellsize;
        double hill = 40 * Math.exp(-Math.pow((lon - ridge.lon) / .0044, 2) - Math.pow((lat - ridge.lat) / .0025, 2));
        raster.eval_array[row * raster.ncols + col] = (short) Math.round(100 + hill);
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

  private static String withClimbTier(String brf, String tier) {
    if (tier.equals("balanced")) return brf;
    String[] factors = tier.equals("flat") ? new String[]{"145", "0.8", "60", "1.2"} : new String[]{"18", "3.5", "15", "2.5"};
    String[] keys = {"uphillcost", "uphillcutoff", "downhillcost", "downhillcutoff"};
    for (int i = 0; i < keys.length; i++) {
      brf = brf.replaceFirst("(?m)^(\\s*assign\\s+" + keys[i] + "\\s*=\\s*)[\\d.]+", "$1 " + factors[i]);
    }
    return brf;
  }

  private static Map<String, Path> profiles(Path working, Path official, Path current, Path old) throws Exception {
    var profiles = new LinkedHashMap<String, Path>();
    Files.copy(official.resolve("lookups.dat"), working.resolve("lookups.dat"), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    for (String version : List.of("old", "current")) {
      for (String mode : List.of("frontage-first", "main-road")) {
        var profile = (version.equals("current") ? current : old).resolve("cycling-" + mode + ".brf");
        for (String tier : List.of("flat", "balanced", "climber")) {
          String id = version + "/" + mode + "/" + tier;
          Path target = working.resolve(id.replace('/', '-') + ".brf");
          String content = Files.readString(profile);
          Files.writeString(target, version.equals("current") && mode.equals("main-road")
            ? content : withClimbTier(content, tier));
          profiles.put(id, target);
        }
      }
    }
    profiles.put("upstream/trekking", official.resolve("trekking.brf"));
    profiles.put("upstream/fastbike", official.resolve("fastbike.brf"));
    return profiles;
  }

  private static String expectedBranch(String scenario, String profile) {
    boolean frontage = profile.contains("/frontage-first/");
    return switch (scenario) {
      case "road-class", "protected-cycleway", "painted-bike-lane", "shared-lane-with-traffic", "residential-vs-fast",
           "trunk-tunnel-with-sidewalk", "trunk-bridge-mixed-traffic", "rough-vs-paved" ->
        frontage ? "detour" : "direct";
      case "bicycle-prohibited-with-track", "secondary-against-oneway", "turn-restriction" -> "detour";
      case "bicycle-access-override", "trunk-bridge-with-bike-track", "negative-oneway-exempt",
           "ferry-vs-motorway", "turn-except-bicycle" -> "direct";
      case "ridge" -> !frontage || profile.endsWith("/climber") ? "direct" : "detour";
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
        if (entry.getKey().startsWith("current/main-road/") && track.cost != track.distance) {
          throw new IllegalStateException(scenario + ": main-road cost " + track.cost + " differs from length " + track.distance);
        }
      }
    }
  }

  public static void main(String[] args) throws Exception {
    Locale.setDefault(Locale.ROOT);
    Path working = Path.of(args[1]);
    Files.createDirectories(working);
    if (args[0].equals("make")) buildFixture(working);
    else routeMatrix(working, Path.of(args[2]), Path.of(args[3]), Path.of(args[4]));
  }
}
