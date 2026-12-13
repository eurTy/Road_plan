import btools.expressions.BExpressionContext;
import btools.expressions.BExpressionContextNode;
import btools.expressions.BExpressionContextWay;
import btools.expressions.BExpressionMetaData;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

public final class BrfExpressionProbe {
  public static void main(String[] args) throws Exception {
    BExpressionMetaData metadata = new BExpressionMetaData();
    BExpressionContextWay way = new BExpressionContextWay(0, metadata);
    BExpressionContextNode node = new BExpressionContextNode(0, metadata);
    metadata.readMetaData(new File(args[0]));
    File profile = new File(args[1]);
    way.setForeignContext(node);
    node.setForeignContext(way);
    var parameters = new java.util.LinkedHashMap<String, String>();
    for (int i = 2; i < args.length; i++) {
      String[] pair = args[i].split("=", 2);
      parameters.put(pair[0], pair[1]);
    }
    way.parseFile(profile, "global", parameters);
    node.parseFile(profile, "global", parameters);
    BufferedReader lines = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    for (String line; (line = lines.readLine()) != null;) {
      String[] fields = line.split("\t", -1);
      boolean isNode = fields[1].equals("node");
      boolean reverse = fields[1].equals("reverse");
      BExpressionContext context = isNode ? node : way;
      int[] tags = context.createNewLookupData();
      for (int i = 2; i < fields.length; i++) {
        String[] tag = fields[i].split("=", 2);
        context.addLookupValue(tag[0], tag[1], tags);
      }
      context.evaluate(reverse, context.encode(tags));
      System.out.println(String.join("\t", fields[0],
          Float.toString(isNode ? node.getInitialcost() : way.getCostfactor()),
          Float.toString(context.getVariableValue("hascycleway", -1)),
          Float.toString(context.getVariableValue("is_unpaved_way", -1)),
          Float.toString(context.getVariableValue("is_motor_tunnel", -1)),
          Float.toString(context.getVariableValue("elevationbufferreduce", -1)),
          Float.toString(context.getVariableValue("is_motor_trunk", -1)),
          Float.toString(isNode ? 0 : way.getInitialcost())));
    }
  }
}
