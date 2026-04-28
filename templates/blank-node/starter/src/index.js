import http from "node:http";

const port = Number(process.env.PORT ?? 3000);

const server = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/plain" });
  response.end("blank-node is running\n");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`blank-node listening on ${port}`);
});
