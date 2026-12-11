// The source hashes refer to the same pinned BRouter release as brouter.jar.
export const upstreamSources = {
  'brouter-codec/src/main/java/btools/codec/MicroCache.java': '4f14106aca23f41e5d1a75a7710d3c33a092f02d8b1eab2f47659aaa523cad7a',
  'brouter-mapaccess/src/main/java/btools/mapaccess/NodesCache.java': '5c4b6ea9995b9fa489dc0e0da4b75ae8d962c10da5bc404470725f175beb27b9',
  'brouter-core/src/main/java/btools/router/RoutingContext.java': '094919f9d7d374e83e979d34c4181f79241aeec885b45d1d6c20819887d7ce13',
  'brouter-core/src/main/java/btools/router/RoutingEngine.java': 'ec9afa5403d83fe892413d852034eacf568978b35d3ccadcc4f62ba5a0f76e78',
  'brouter-core/src/main/java/btools/router/OsmPath.java': 'f21538165c9109135e80e1805660692253e8828aa8f6375c299cb8c5e11dece9',
  'brouter-core/src/main/java/btools/router/OsmPathElement.java': '4230fb5bcdf014398e665b0aaf2bd715c5412e5b0f853ebeeb062efabfb455c8',
  'brouter-core/src/main/java/btools/router/StdPath.java': '09c3afa3e0ea34cea5bfff6c65194c49abfceb6fe6195e683e28b7ca051fdd79'
}

const edits = {
  'MicroCache.java': [
    ['  public final boolean getAndClear(long id64) {', `  public final boolean getAndClear(long id64) {
    return seekNode(id64, true);
  }

  public final boolean seekNode(long id64, boolean consume) {`],
    [`        fapos[n] |= 0x80000000; // mark deleted
        delbytes += aboffsetEnd - aboffset;
        delcount++;`, `        if (consume) {
          fapos[n] |= 0x80000000; // mark deleted
          delbytes += aboffsetEnd - aboffset;
          delcount++;
        }`]
  ],
  'NodesCache.java': [
    ['  private boolean directWeaving =', '  private final boolean structureView;\n  private boolean directWeaving ='],
    ['    this.maxmemtiles = maxmem / 8;', `    this(segmentDir, ctxWay, forceSecondaryData, maxmem, oldCache, detailed, false);
  }

  public static NodesCache structureView(File segmentDir, BExpressionContextWay ctxWay, boolean forceSecondaryData) {
    return new NodesCache(segmentDir, ctxWay, forceSecondaryData, 64L * 1024 * 1024, null, false, true);
  }

  private NodesCache(File segmentDir, BExpressionContextWay ctxWay, boolean forceSecondaryData, long maxmem,
      NodesCache oldCache, boolean detailed, boolean structureView) {
    this.structureView = structureView;
    this.maxmemtiles = maxmem / 8;`],
    ['    if (ctxWay != null) {', '    if (!structureView && ctxWay != null) {'],
    ['    for (int i = 0; i < fileRows.length; i++) {', `    if (structureView) {
      clean(true);
      cacheSum = 0;
      return;
    }

    for (int i = 0; i < fileRows.length; i++) {`],
    ['segment = osmf.createMicroCache(ilon, ilat, dataBuffers, expCtxWay, waypointMatcher, directWeaving ? nodesMap : null);',
      `segment = structureView
          ? osmf.createMicroCache(ilon, ilat, dataBuffers, null, null, null)
          : osmf.createMicroCache(ilon, ilat, dataBuffers, expCtxWay, waypointMatcher, directWeaving ? nodesMap : null);`],
    ['        cacheSum += segment.getDataSize();', '        cacheSum += segment.getDataSize() + (structureView ? 8L * segment.getSize() : 0);'],
    ['  public boolean obtainNonHollowNode(OsmNode node) {', `  public boolean readStructureNode(OsmNode node, OsmNodesMap pending) {
    if (!node.isHollow()) return true;
    MicroCache segment = getSegmentFor(node.ilon, node.ilat);
    if (segment == null || !segment.seekNode(node.getIdFromPos(), false)) return false;
    node.parseNodeBody(segment, pending, pending.getByteArrayUnifier());
    return !node.isHollow();
  }

  public boolean obtainNonHollowNode(OsmNode node) {`]
  ],
  'RoutingContext.java': [
    ['  public GeometryDecoder geometryDecoder', '  BRouterStructureGrades structureGrades;\n\n  public GeometryDecoder geometryDecoder']
  ],
  'RoutingEngine.java': [
    ['    boolean cachedProfile = ProfileCache.parseProfile(rc);', `    boolean cachedProfile = ProfileCache.parseProfile(rc);
    if (engineMode == BROUTER_ENGINEMODE_ROUTING && rc.bikeMode && !Boolean.getBoolean("roadplan.disableStructureGrades")) {
      rc.structureGrades = new BRouterStructureGrades(segmentDir, rc);
    }`],
    ['      ProfileCache.releaseProfile(routingContext);', `      if (routingContext.structureGrades != null) {
        routingContext.structureGrades.close();
        routingContext.structureGrades = null;
      }
      ProfileCache.releaseProfile(routingContext);`, 2],
    ['      if (nLast != null) {\n        short ele_last = nLast.getSElev();', `      if (n.message.wayKeyValues != null && n.message.wayKeyValues.contains(" roadplan:portal_grade_unknown=1")) {
        ehb = 0.;
      } else if (nLast != null) {
        short ele_last = nLast.getSElev();`]
  ],
  'OsmPath.java': [
    ['  static int seg = 1;', '  short structureEndElevation = Short.MIN_VALUE;\n  boolean sectionGradeUnknown;\n  static int seg = 1;'],
    ['    // evaluate the way tags', `    BRouterStructureGrades.Leg structureGrade = rc.structureGrades == null ? null : rc.structureGrades.get(sourceNode, targetNode, link);
    int structureDistance = 0;
    short rawElevation = sourceNode.selev;
    if (structureGrade != null) ele1 = structureGrade.elevation(0);

    // evaluate the way tags`],
    ['      ele2 = originEle2;', `      sectionGradeUnknown = structureGrade == null && rc.structureGrades != null &&
        rc.structureGrades.unknownApproach(link, nsection == 0 ? sourceNode : null, transferNode == null ? targetNode : null,
          rawElevation, originEle2, lon1, lat1, lon2, lat2);
      rawElevation = originEle2;
      int structureSectionStart = structureDistance;
      if (structureGrade != null) {
        structureDistance += BRouterStructureGrades.distance(lon1, lat1, lon2, lat2);
        originEle2 = structureGrade.elevation(structureDistance);
      }
      ele2 = originEle2;`],
    ['              ele1 = interpolateEle(ele1, ele2, 1. - rc.wayfraction);', `              ele1 = structureGrade == null ? interpolateEle(ele1, ele2, 1. - rc.wayfraction)
                : structureGrade.elevation(structureSectionStart + (structureDistance - structureSectionStart)
                  * BRouterStructureGrades.fraction(lon1, lat1, lon2, lat2, rc.ilonshortest, rc.ilatshortest));`],
    ['      double elevation = ele2 == Short.MIN_VALUE ? 100. : ele2 / 4.;', `      if (sectionGradeUnknown) {
        delta_h = 0.;
      } else if (structureGrade != null) {
        delta_h = structureGrade.risePerMetre() * dist * (rc.inverseDirection ? -1 : 1);
        if (stopAtEndpoint) {
          ele2 = structureGrade.elevation(structureSectionStart + (structureDistance - structureSectionStart)
            * BRouterStructureGrades.fraction(lon1, lat1, lon2, lat2, rc.ilonshortest, rc.ilatshortest));
          originEle2 = ele2;
        }
      }
      double elevation = ele2 == Short.MIN_VALUE ? 100. : ele2 / 4.;`],
    [`        message.lon = lon2;
        message.lat = lat2;
        message.ele = originEle2;
        message.wayKeyValues = rc.expctxWay.getKeyValueDescription(isReverse, description);`,
      `        boolean clippedElevationSegment = (structureGrade != null || sectionGradeUnknown) && stopAtEndpoint;
        message.lon = clippedElevationSegment ? rc.ilonshortest : lon2;
        message.lat = clippedElevationSegment ? rc.ilatshortest : lat2;
        message.ele = clippedElevationSegment ? ele2 : originEle2;
        message.wayKeyValues = rc.expctxWay.getKeyValueDescription(isReverse, description);
        if (sectionGradeUnknown) {
          message.wayKeyValues += " roadplan:portal_grade_unknown=1";
        } else if (structureGrade != null && !rc.inverseRouting) {
          message.wayKeyValues += " roadplan:structure_grade=" + structureGrade.risePerMetre();
        }`],
    ['        selev = ele2;', '        selev = ele2;\n        if (structureGrade != null) structureEndElevation = ele2;']
  ],
  'OsmPathElement.java': [
    ['    OsmPathElement pe = create(n.getILon(), n.getILat(), n.getSElev(), path.originElement);',
      `    short elevation = path.structureEndElevation == Short.MIN_VALUE ? n.getSElev() : path.structureEndElevation;
    OsmPathElement pe = create(n.getILon(), n.getILat(), elevation, path.originElement);`]
  ],
  'StdPath.java': [
    [`    ehbd += -delta_h_micros - dist * downhillcutoff;
    ehbu += delta_h_micros - dist * uphillcutoff;`, `    if (sectionGradeUnknown) {
      ehbd = ehbu = 0;
    } else {
      ehbd += -delta_h_micros - dist * downhillcutoff;
      ehbu += delta_h_micros - dist * uphillcutoff;
    }`],
    ['    if (ehbd > rc.elevationpenaltybuffer) {', '    if (!sectionGradeUnknown && ehbd > rc.elevationpenaltybuffer) {'],
    ['    if (ehbu > rc.elevationpenaltybuffer) {', '    if (!sectionGradeUnknown && ehbu > rc.elevationpenaltybuffer) {']
  ]
}

export function patchStructureSource(name, source) {
  let patched = source.replaceAll('\r\n', '\n')
  for (const [before, after, expected = 1] of edits[name]) {
    if (patched.split(before).length - 1 !== expected) throw new Error(`BRouter patch context changed in ${name}`)
    patched = patched.replaceAll(before, after)
  }
  return patched
}
