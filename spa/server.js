// Serves the built SPA. The socket server is part of the API, see api/src/socket.
const express = require("express");
const path = require("path");

const app = express();

app.use(express.static("dist"));

// serves the SPA
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "/dist/index.html"));
});

const port = process.env.WEBSOCKET_PORT || 8000;
app.listen(port);
console.log(`listening on port:${port}`);
