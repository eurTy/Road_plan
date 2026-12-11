package roadplan.routing;

import btools.server.RouteServer;
import java.io.IOException;

/** Binds the Java server lifetime to the Electron process that owns its stdin pipe. */
public final class ParentBoundRouteServer {
    private ParentBoundRouteServer() { }

    public static void main(String[] args) throws Exception {
        Thread parentWatcher = new Thread(ParentBoundRouteServer::watchParent, "roadplan-parent-pipe");
        parentWatcher.setDaemon(true);
        parentWatcher.start();
        RouteServer.main(args);
    }

    private static void watchParent() {
        try {
            while (System.in.read() != -1) {
                // Electron keeps this pipe open and sends no application data.
            }
        } catch (IOException ignored) {
            // A broken parent pipe has the same lifetime semantics as EOF.
        }
        // Release the listener even if a route computation or Java shutdown hook is still running.
        Runtime.getRuntime().halt(0);
    }
}
