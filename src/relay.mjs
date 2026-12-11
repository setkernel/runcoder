// A small relay on this computer between Qwen Code and the tunnel, so runcoder sees when the model
// is being used: Qwen Code talks to 127.0.0.1:RUNCODER_PORT (this relay), which passes every
// request on to the tunnel one port up. It listens on 127.0.0.1 only, so nothing else on the
// network can reach the model through it. Only Qwen Code's requests (/v1/...) count as use;
// runcoder's own checks (/api/...) do not. A web page in a browser on this computer can send
// requests to 127.0.0.1 too, and under a host name of its own that points here (DNS rebinding) it
// could read the answers; so a request is answered only if it names this address as its Host.

import http from "node:http";

export class Relay {
  constructor(port, target) {
    this.port = port;
    this.target = target;
    this.lastUse = 0; // when a request last started or ended
    this.inFlight = 0; // requests still running, such as a long answer being written
    this.server = null;
  }

  start() {
    this.server = http.createServer((req, res) => {
      const port = req.socket.localPort; // the port listened on, also when started on port 0
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(req.headers.host).toLowerCase())) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        return res.end("runcoder answers only requests for its own address\n");
      }
      const use = req.url.startsWith("/v1/");
      if (use) {
        this.inFlight++;
        this.lastUse = Date.now();
      }
      let done = false;
      const up = http.request({ host: "127.0.0.1", port: this.target, method: req.method, path: req.url, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      });
      const finish = () => {
        if (done) return;
        done = true;
        if (use) {
          this.inFlight--;
          this.lastUse = Date.now();
        }
        // Qwen Code went away before the answer ended (Esc cancels an answer): close the request to
        // the server too, so it stops writing an answer nobody reads and is free for the next one.
        if (!res.writableFinished) up.destroy();
      };
      res.on("close", finish);
      up.on("error", () => {
        if (res.destroyed) return; // closed by finish() above, or Qwen Code already gone
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(up);
    });
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => resolve(this));
    });
  }

  // Used within the last `minutes` (in real minutes scaled by timeScale), or a request is running.
  usedWithin(ms) {
    return this.inFlight > 0 || (this.lastUse > 0 && Date.now() - this.lastUse < ms);
  }

  close() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    this.server.close();
    this.server = null;
  }
}
