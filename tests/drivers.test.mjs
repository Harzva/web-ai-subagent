import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createCdpSession, createCdpPage } from "../src/drivers/cdp-driver.mjs";
import { DRIVER_ERROR_CODES } from "../src/drivers/types.mjs";

/**
 * Minimal RFC 6455 WebSocket server helper (zero dependencies) for deterministic CDP testing.
 */
function encodeWsTextFrame(str) {
  const payload = Buffer.from(str, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsFrameParser(socket, onTextMessage) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let payloadLen = buf[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;
      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i % 4];
        }
      }
      buf = buf.subarray(offset + payloadLen);

      if (opcode === 0x8) {
        try { socket.end(); } catch {}
        return;
      }
      if (opcode === 0x9) {
        // Pong
        const pong = Buffer.alloc(2 + payload.length);
        pong[0] = 0x8a;
        pong[1] = payload.length;
        payload.copy(pong, 2);
        socket.write(pong);
        continue;
      }
      if (opcode === 0x1) {
        onTextMessage(payload.toString("utf8"));
      }
    }
  });
}

async function startMockCdpServer({
  browserProduct = "Chrome/134.0.0.0",
  userAgent = "Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36",
  outerWidth = 1440,
  outerHeight = 900,
  webdriver = false,
  failCreateTarget = false,
  missingDirectInput = false,
  emitFileChooserOnClick = false,
} = {}) {
  const httpLog = [];
  const wsCalls = [];
  const existingTabs = [
    { id: "existing-user-tab-1", type: "page", url: "https://mail.google.com/", title: "Inbox" },
  ];
  const createdTargets = new Set();
  const closedTargets = new Set();
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    httpLog.push({ method: req.method, path: urlPath });

    if (urlPath === "/json/version") {
      const port = server.address().port;
      const body = JSON.stringify({
        Browser: browserProduct,
        "User-Agent": userAgent,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock-browser`,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
      return;
    }

    if (urlPath === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(existingTabs));
      return;
    }

    if (urlPath === "/json/new") {
      if (req.method === "GET") {
        // Chrome 111+ rejects GET /json/new with 405
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Method Not Allowed");
        return;
      }
      if (req.method === "PUT") {
        const port = server.address().port;
        const tid = `target_put_${createdTargets.size + 1}`;
        createdTargets.add(tid);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: tid,
            type: "page",
            url: "about:blank",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${tid}`,
          })
        );
        return;
      }
    }

    if (urlPath.startsWith("/json/close/")) {
      const tid = urlPath.slice("/json/close/".length);
      closedTargets.add(tid);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Target is closing");
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n")
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    const sendObj = (obj) => {
      if (!socket.destroyed) {
        socket.write(encodeWsTextFrame(JSON.stringify(obj)));
      }
    };

    attachWsFrameParser(socket, (raw) => {
      const msg = JSON.parse(raw);
      wsCalls.push({ method: msg.method, params: msg.params || {}, sessionId: msg.sessionId || null });

      const reply = (result = {}) => {
        const resp = { id: msg.id, result };
        if (msg.sessionId) resp.sessionId = msg.sessionId;
        sendObj(resp);
      };
      const replyError = (message) => {
        const resp = { id: msg.id, error: { code: -32000, message } };
        if (msg.sessionId) resp.sessionId = msg.sessionId;
        sendObj(resp);
      };

      switch (msg.method) {
        case "Target.createTarget": {
          if (failCreateTarget) {
            replyError("Target.createTarget disabled in mock");
            return;
          }
          const tid = `target_ws_${createdTargets.size + 1}`;
          createdTargets.add(tid);
          reply({ targetId: tid });
          return;
        }
        case "Target.attachToTarget": {
          reply({ sessionId: `sid_${msg.params.targetId}` });
          return;
        }
        case "Target.closeTarget": {
          closedTargets.add(msg.params.targetId);
          reply({ success: true });
          return;
        }
        case "Target.activateTarget": {
          reply({});
          return;
        }
        case "Page.enable":
        case "Runtime.enable":
        case "DOM.enable":
        case "Network.enable":
        case "Page.bringToFront":
        case "Page.addScriptToEvaluateOnNewDocument":
        case "Page.setInterceptFileChooserDialog":
        case "DOM.setFileInputFiles":
        case "Runtime.releaseObject":
        case "Input.dispatchMouseEvent":
        case "Input.dispatchKeyEvent":
        case "Input.insertText": {
          reply({ identifier: "1" });
          return;
        }
        case "Runtime.evaluate": {
          const expr = String(msg.params?.expression || "");
          if (expr.includes("outerWidth")) {
            reply({ result: { type: "object", value: { outerWidth, outerHeight, webdriver } } });
            return;
          }
          if (expr.includes("window.location.href")) {
            reply({ result: { type: "string", value: "https://gemini.google.com/app" } });
            return;
          }
          if (expr.includes("querySelectorAll")) {
            if (missingDirectInput) {
              reply({ result: { type: "object", subtype: "null", value: null } });
            } else {
              reply({ result: { type: "object", objectId: "obj_input_1" } });
            }
            return;
          }
          if (expr.includes("__TRIGGER_CHOOSER__") && emitFileChooserOnClick) {
            reply({ result: { type: "boolean", value: true } });
            setTimeout(() => {
              sendObj({
                method: "Page.fileChooserOpened",
                sessionId: msg.sessionId,
                params: { frameId: "F1", backendNodeId: 777, mode: "selectSingle" },
              });
            }, 15);
            return;
          }
          reply({ result: { type: "boolean", value: true } });
          return;
        }
        default:
          reply({});
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    httpLog,
    wsCalls,
    existingTabs,
    createdTargets,
    closedTargets,
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("Mock CDP: allocates isolated tab via Target.createTarget + attachToTarget(flatten), never calls GET /json/new or /json/list, and closes only its own tab", async () => {
  const mock = await startMockCdpServer({ outerWidth: 1440, webdriver: true });
  try {
    // Also verify GET /json/new directly returns 405 on the mock server
    const getNewRes = await fetch(`${mock.endpoint}/json/new`);
    assert.equal(getNewRes.status, 405);
    mock.httpLog.length = 0;

    // Headed Chrome with navigator.webdriver === true MUST be ALLOWED in safe mode
    const session = await createCdpSession({
      cdpUrl: mock.endpoint,
      safetyMode: "safe",
      allowHeadless: false,
    });
    assert.equal(session.kind, "cdp");
    assert.equal(session.info.isLoopback, true);
    assert.equal(session.info.isHeadless, false);

    // Must NOT have called GET /json/new or GET /json/list
    assert.equal(mock.httpLog.some((r) => r.path === "/json/new" && r.method === "GET"), false);
    assert.equal(mock.httpLog.some((r) => r.path === "/json/list"), false);

    // Must have called Target.createTarget and Target.attachToTarget({ flatten: true })
    const createCall = mock.wsCalls.find((c) => c.method === "Target.createTarget");
    const attachCall = mock.wsCalls.find((c) => c.method === "Target.attachToTarget");
    assert.ok(createCall, "expected Target.createTarget");
    assert.ok(attachCall && attachCall.params.flatten === true, "expected Target.attachToTarget flatten:true");
    assert.equal(mock.createdTargets.has("existing-user-tab-1"), false);

    // Dual-inject installInitHook calls BOTH Page.addScriptToEvaluateOnNewDocument and Runtime.evaluate
    await session.page.installInitHook("window.__HOOK__ = true;");
    const newDocCall = mock.wsCalls.find(
      (c) => c.method === "Page.addScriptToEvaluateOnNewDocument" && c.params.source === "window.__HOOK__ = true;"
    );
    const evalHookCall = mock.wsCalls.find(
      (c) => c.method === "Runtime.evaluate" && c.params.expression === "window.__HOOK__ = true;"
    );
    assert.ok(newDocCall, "expected Page.addScriptToEvaluateOnNewDocument");
    assert.ok(evalHookCall, "expected immediate Runtime.evaluate dual-injection");

    // Loopback direct DOM.setFileInputFiles
    const uploadRes = await session.page.setInputFiles('input[type="file"]', ["/tmp/a.txt"]);
    assert.equal(uploadRes.method, "DOM.setFileInputFiles");
    const setFilesCall = mock.wsCalls.find((c) => c.method === "DOM.setFileInputFiles" && c.params.objectId === "obj_input_1");
    assert.ok(setFilesCall);

    await session.close();
    assert.equal(mock.closedTargets.size, 1);
    assert.equal(mock.closedTargets.has("existing-user-tab-1"), false);
  } finally {
    await mock.close();
  }
});

test("Mock CDP: falls back to PUT /json/new when Target.createTarget fails, and supports Page.fileChooserOpened fallback", async () => {
  const mock = await startMockCdpServer({
    failCreateTarget: true,
    missingDirectInput: true,
    emitFileChooserOnClick: true,
  });
  try {
    const session = await createCdpSession({
      cdpUrl: mock.endpoint,
      safetyMode: "safe",
    });

    // Verified PUT /json/new used (never GET /json/new)
    assert.equal(mock.httpLog.some((r) => r.path === "/json/new" && r.method === "PUT"), true);
    assert.equal(mock.httpLog.some((r) => r.path === "/json/new" && r.method === "GET"), false);

    // Missing direct input -> falls back to Page.setInterceptFileChooserDialog + Page.fileChooserOpened (backendNodeId)
    const uploadRes = await session.page.setInputFiles('input[type="file"]', ["/tmp/doc.txt"], {
      triggerClickFn: async () => {
        await session.page.evaluate("__TRIGGER_CHOOSER__");
      },
      timeoutMs: 3000,
    });
    assert.equal(uploadRes.method, "Page.fileChooserOpened");
    assert.equal(uploadRes.count, 1);
    const chooserSetFiles = mock.wsCalls.find(
      (c) => c.method === "DOM.setFileInputFiles" && c.params.backendNodeId === 777
    );
    assert.ok(chooserSetFiles, "expected DOM.setFileInputFiles with backendNodeId from Page.fileChooserOpened");

    // handOff activates target and preserves tab on close
    const handoff = await session.handOff("captcha");
    assert.equal(handoff.handedOff, true);
    assert.equal(handoff.preserveTab, true);
    await session.close();
    assert.equal(mock.closedTargets.size, 0, "tab should be preserved after handOff");
  } finally {
    await mock.close();
  }
});

test("Mock CDP: rejects non-loopback wss:// file upload with CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED (exit 2)", async () => {
  const fakeClient = {
    sessionId: "sid_remote",
    async send() {
      throw new Error("Should not send CDP command for remote file upload");
    },
    waitForEvent() {
      throw new Error("Should not wait for event");
    },
  };
  const remotePage = createCdpPage(fakeClient, {
    kind: "cdp",
    endpoint: "wss://remote-browser.example.com:9222/devtools/browser/abc",
    isLoopback: false,
    isHeadless: false,
  });

  await assert.rejects(
    () => remotePage.setInputFiles('input[type="file"]', ["/tmp/local.txt"]),
    (err) => err.code === DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED && err.exitCode === 2
  );
  await assert.rejects(
    () => remotePage.interceptFileChooser(async () => {}, ["/tmp/local.txt"]),
    (err) => err.code === DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED && err.exitCode === 2
  );
});

test("Mock CDP: blocks HeadlessChrome and outerWidth === 0 in safe mode with HEADLESS_FORBIDDEN_IN_SAFE_MODE (exit 2)", async () => {
  const headlessUaMock = await startMockCdpServer({
    browserProduct: "HeadlessChrome/134.0.0.0",
    userAgent: "Mozilla/5.0 HeadlessChrome/134.0.0.0",
    outerWidth: 1440,
  });
  const zeroWidthMock = await startMockCdpServer({
    browserProduct: "Chrome/134.0.0.0",
    outerWidth: 0,
  });
  try {
    await assert.rejects(
      () => createCdpSession({ cdpUrl: headlessUaMock.endpoint, safetyMode: "safe", allowHeadless: false }),
      (err) => err.code === DRIVER_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE && err.exitCode === 2
    );

    await assert.rejects(
      () => createCdpSession({ cdpUrl: zeroWidthMock.endpoint, safetyMode: "safe", allowHeadless: false }),
      (err) => err.code === DRIVER_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE && err.exitCode === 2
    );

    // Allowed ONLY in turbo mode with explicit allowHeadless: true
    const turboSession = await createCdpSession({
      cdpUrl: headlessUaMock.endpoint,
      safetyMode: "turbo",
      allowHeadless: true,
    });
    assert.equal(turboSession.info.isHeadless, true);
    await turboSession.close();
  } finally {
    await headlessUaMock.close();
    await zeroWidthMock.close();
  }
});
