const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { SftpClient } = require("../dist/sftp-client");

function createClient(configOverrides = {}) {
  const messages = [];
  const connection = {
    console: {
      log: (message) => messages.push({ level: "log", message }),
      warn: (message) => messages.push({ level: "warn", message }),
    },
  };
  const configManager = {
    getRemotePath: (localPath) => path.posix.join("/remote", path.basename(localPath)),
  };
  const client = new SftpClient(
    {
      host: "example.com",
      username: "deploy",
      password: "secret",
      remotePath: "/remote",
      ...configOverrides,
    },
    connection,
    configManager,
  );

  return { client, transport: client.client, messages };
}

function restoreEnvironmentVariable(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

test("uses SSH_AUTH_SOCK for SSH agent authentication", async (t) => {
  const originalSocket = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = "/tmp/zed-sftp-test-agent.sock";
  t.after(() => restoreEnvironmentVariable("SSH_AUTH_SOCK", originalSocket));

  const { client, transport } = createClient({
    password: undefined,
    agent: "$SSH_AUTH_SOCK",
  });
  let connectConfig;

  transport.connect = async (config) => {
    connectConfig = config;
  };
  transport.mkdir = async () => "/remote";
  transport.put = async () => "/remote/index.js";

  await client.uploadFile("/workspace/index.js");

  assert.equal(connectConfig.agent, "/tmp/zed-sftp-test-agent.sock");
  assert.equal(connectConfig.password, undefined);
  assert.equal(connectConfig.privateKey, undefined);
});

test("passes an explicit SSH agent socket through unchanged", async () => {
  const { client, transport } = createClient({
    password: undefined,
    agent: "pageant",
  });
  let connectConfig;

  transport.connect = async (config) => {
    connectConfig = config;
  };
  transport.mkdir = async () => "/remote";
  transport.put = async () => "/remote/index.js";

  await client.uploadFile("/workspace/index.js");

  assert.equal(connectConfig.agent, "pageant");
});

test("reports when SSH_AUTH_SOCK is unavailable", async (t) => {
  const originalSocket = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  t.after(() => restoreEnvironmentVariable("SSH_AUTH_SOCK", originalSocket));

  const { client, transport } = createClient({
    password: undefined,
    agent: "$SSH_AUTH_SOCK",
  });
  transport.connect = async () => {
    assert.fail("transport.connect should not be called without SSH_AUTH_SOCK");
  };

  await assert.rejects(
    client.uploadFile("/workspace/index.js"),
    /SSH agent authentication requires SSH_AUTH_SOCK to be set in Zed's environment/,
  );
});

test("reconnects after the SSH transport closes", async () => {
  const { client, transport } = createClient({ keepalive: 15000 });
  const connectConfigs = [];
  let uploadCount = 0;

  transport.connect = async (config) => {
    connectConfigs.push(config);
  };
  transport.mkdir = async () => "/remote";
  transport.put = async () => {
    uploadCount += 1;
    return "/remote/index.js";
  };

  await client.uploadFile("/workspace/index.js");
  transport.client.emit("close");
  await client.uploadFile("/workspace/index.js");

  assert.equal(connectConfigs.length, 2);
  assert.equal(connectConfigs[0].keepaliveInterval, 15000);
  assert.equal(uploadCount, 2);
});

test("retries an operation once when a stale connection is detected", async () => {
  const { client, transport, messages } = createClient();
  let connectCount = 0;
  let endCount = 0;
  let uploadCount = 0;

  transport.connect = async () => {
    connectCount += 1;
  };
  transport.end = async () => {
    endCount += 1;
    return true;
  };
  transport.mkdir = async () => "/remote";
  transport.put = async () => {
    uploadCount += 1;
    if (uploadCount === 1) {
      throw new Error("put: No SFTP connection available");
    }
    return "/remote/index.js";
  };

  await client.uploadFile("/workspace/index.js");

  assert.equal(connectCount, 2);
  assert.equal(endCount, 1);
  assert.equal(uploadCount, 2);
  assert.equal(
    messages.some(({ message }) => message.includes("reconnecting and retrying once")),
    true,
  );
});

test("supports manually reconnecting without restarting the language server", async () => {
  const { client, transport } = createClient();
  let connectCount = 0;
  let endCount = 0;

  transport.connect = async () => {
    connectCount += 1;
  };
  transport.end = async () => {
    endCount += 1;
    return true;
  };

  await Promise.all([client.reconnect(), client.reconnect()]);
  await client.reconnect();

  assert.equal(connectCount, 2);
  assert.equal(endCount, 2);
});

test("does not reconnect for an SFTP operation error", async () => {
  const { client, transport } = createClient();
  let connectCount = 0;
  let endCount = 0;

  transport.connect = async () => {
    connectCount += 1;
  };
  transport.end = async () => {
    endCount += 1;
    return true;
  };
  transport.mkdir = async () => {
    const error = new Error("mkdir: Permission denied");
    error.code = "EACCES";
    throw error;
  };

  await assert.rejects(client.uploadFile("/workspace/index.js"), /Permission denied/);

  assert.equal(connectCount, 1);
  assert.equal(endCount, 0);
});

test("batch sync stages every upload before renaming any into place", async () => {
  const { client, transport } = createClient();
  const calls = [];
  transport.connect = async () => {};
  transport.mkdir = async (dir) => calls.push(`mkdir ${dir}`);
  transport.put = async (local, remote) => calls.push(`put ${remote}`);
  transport.posixRename = async (from, to) => calls.push(`rename ${to}`);
  transport.delete = async (remote) => {
    if (remote === "/remote/olddir") throw new Error("is a directory");
    calls.push(`delete ${remote}`);
  };
  transport.rmdir = async (dir) => calls.push(`rmdir ${dir}`);

  await client.syncBatch(["/workspace/a.py", "/workspace/b.yml"], ["/workspace/gone.py", "/workspace/olddir"]);

  const lastPut = Math.max(...calls.map((call, index) => (call.startsWith("put") ? index : -1)));
  const firstRename = calls.findIndex((call) => call.startsWith("rename"));
  assert.ok(lastPut < firstRename, calls.join("\n"));
  assert.ok(calls.includes("put /remote/a.py.zed-sftp-tmp"));
  assert.ok(calls.includes("rename /remote/b.yml"));
  assert.ok(calls.includes("delete /remote/gone.py"));
  assert.ok(calls.includes("rmdir /remote/olddir"));
});

test("batch sync removes staged files and renames nothing when an upload fails", async () => {
  const { client, transport } = createClient();
  const deleted = [];
  let renamed = false;
  transport.connect = async () => {};
  transport.mkdir = async () => {};
  transport.put = async (local) => {
    if (local.endsWith("bad.py")) throw new Error("permission denied");
  };
  transport.posixRename = async () => {
    renamed = true;
  };
  transport.delete = async (remote) => deleted.push(remote);

  await assert.rejects(client.syncBatch(["/workspace/ok.py", "/workspace/bad.py"], []), /permission denied/);
  assert.equal(renamed, false);
  assert.deepEqual(deleted.sort(), ["/remote/bad.py.zed-sftp-tmp", "/remote/ok.py.zed-sftp-tmp"]);
});

test("workspace sync skips ignored paths", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const { ConfigManager } = require("../dist/config");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zed-sftp-sync-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, ".zed"));
  fs.writeFileSync(
    path.join(workspace, ".zed", "sftp.json"),
    JSON.stringify({ host: "h", username: "u", password: "p", remotePath: "/remote", ignore: [".env", "*.pem", ".zed", ".DS_Store"] }),
  );
  const manager = new ConfigManager(workspace);
  const config = await manager.loadConfig();
  const client = new SftpClient(config, { console: { log() {}, warn() {} } }, manager);
  const transport = client.client;
  let options;
  transport.connect = async () => {};
  transport.uploadDir = async (src, dst, opts) => {
    options = opts;
  };

  await client.syncFolder(workspace);

  const allowed = (relative) => options.filter(path.join(workspace, relative));
  assert.equal(allowed(".git"), false);
  assert.equal(allowed("node_modules"), false);
  assert.equal(allowed("src/app/node_modules"), false);
  assert.equal(allowed(".env"), false);
  assert.equal(allowed("deploy.pem"), false);
  assert.equal(allowed("keys/nested/deploy.pem"), false);
  assert.equal(allowed("src/.DS_Store"), false);
  assert.equal(allowed(".zed"), false);
  assert.equal(allowed("src/app/a.py"), true);
  assert.equal(allowed("dev-compose.yml"), true);
});
