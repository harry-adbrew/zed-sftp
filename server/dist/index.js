"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const node_1 = require("vscode-languageserver/node");
const vscode_languageserver_textdocument_1 = require("vscode-languageserver-textdocument");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const sftp_client_1 = require("./sftp-client");
const config_1 = require("./config");
const commands_1 = require("./commands");
const workspace_1 = require("./workspace");
// Add error handlers
process.on("uncaughtException", (error) => {
    console.error("Uncaught Exception:", error);
    process.exit(1);
});
process.on("unhandledRejection", (reason, promise) => {
    console.error("Unhandled Rejection at:", promise, "reason:", reason);
});
// Create a connection for the server
const connection = (0, node_1.createConnection)(node_1.ProposedFeatures.all);
// Create a simple text document manager
const documents = new node_1.TextDocuments(vscode_languageserver_textdocument_1.TextDocument);
let workspaceFolder;
let configManager;
let sftpClient;
let selectedProfile;
let canWatchFiles = false;
let watching = false;
// Keep the active connection and path mappings stable for the duration of a transfer.
let pending = Promise.resolve();
function inOrder(operation) {
    const result = pending.then(operation);
    pending = result.then(() => { }, () => { });
    return result;
}
// Debounced so a branch switch or pull reaches the server as one staged batch.
const changes = new Map();
let flushTimer;
function queueChange(filePath, kind) {
    changes.set(filePath, kind);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => void inOrder(flushChanges), 1000);
}
async function flushChanges() {
    const batch = [...changes];
    changes.clear();
    if (!configManager || batch.length === 0) {
        return;
    }
    try {
        const loaded = await loadSftpClient();
        if (!loaded) {
            return;
        }
        const { config, client } = loaded;
        const uploads = [];
        const deletes = [];
        for (const [filePath, kind] of batch) {
            if (!configManager.isInContext(filePath) || configManager.shouldIgnore(filePath) || !configManager.shouldWatch(filePath)) {
                continue;
            }
            if (kind === "delete") {
                if (config.watcher?.autoDelete)
                    deletes.push(filePath);
            }
            else if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
                uploads.push(filePath);
            }
        }
        const total = uploads.length + deletes.length;
        if (total === 0) {
            return;
        }
        try {
            await client.syncBatch(uploads, deletes);
        }
        catch (error) {
            // Keep failed paths queued so the next change retries them, unless a newer event replaced them.
            for (const filePath of uploads)
                if (!changes.has(filePath))
                    changes.set(filePath, "upload");
            for (const filePath of deletes)
                if (!changes.has(filePath))
                    changes.set(filePath, "delete");
            connection.console.error(`Sync failed: ${error}`);
            connection.window.showErrorMessage(`Sync failed: ${error} (${total} files will retry on the next change)`);
            return;
        }
        connection.window.showInformationMessage(total === 1 ? `Synced: ${path.basename(uploads[0] ?? deletes[0])}` : `Synced ${total} files`);
        const command = config.watcher?.postSyncCommand;
        if (total > 1 && command) {
            connection.console.log(`Running post-sync command: ${command}`);
            const output = await client.runRemoteCommand(command);
            if (output.trim())
                connection.console.log(output.trim());
        }
    }
    catch (error) {
        connection.console.error(`Sync failed: ${error}`);
        connection.window.showErrorMessage(`Sync failed: ${error}`);
    }
}
async function loadSftpClient() {
    if (!configManager) {
        return null;
    }
    const config = await configManager.loadConfig(selectedProfile);
    if (!config) {
        return null;
    }
    if (!sftpClient) {
        sftpClient = new sftp_client_1.SftpClient(config, connection, configManager);
    }
    else {
        await sftpClient.updateConfig(config);
    }
    return { config, client: sftpClient };
}
connection.onInitialize((params) => {
    workspaceFolder = (0, workspace_1.getWorkspaceFolder)(params);
    canWatchFiles = params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration === true;
    const result = {
        capabilities: {
            textDocumentSync: {
                openClose: true,
                change: node_1.TextDocumentSyncKind.Full,
                save: {
                    includeText: false,
                },
            },
            codeActionProvider: true,
            executeCommandProvider: {
                commands: [...commands_1.SFTP_COMMANDS],
            },
        },
    };
    return result;
});
connection.onInitialized(async () => {
    connection.console.log("SFTP Language Server initialized");
    if (workspaceFolder) {
        try {
            configManager = new config_1.ConfigManager(workspaceFolder);
            const loaded = await loadSftpClient();
            if (loaded) {
                const { config } = loaded;
                connection.console.log(`SFTP config loaded for ${config.host}`);
                // Log context path if set
                if (config.context) {
                    connection.console.log(`Context path: ${config.context} -> ${configManager.getContextPath()}`);
                }
                if (config.uploadOnSave) {
                    connection.console.log("Upload on save is enabled");
                }
                if (config.watcher?.autoUpload) {
                    if (canWatchFiles) {
                        // Zed does the watching; config.watcher.files is applied when the batch is flushed.
                        await connection.client.register(node_1.DidChangeWatchedFilesNotification.type, {
                            watchers: [{ globPattern: "**/*" }],
                        });
                        watching = true;
                        connection.console.log("File watcher is enabled");
                    }
                    else {
                        connection.console.warn("watcher.autoUpload is set, but the editor does not support file watching");
                    }
                }
            }
            else {
                connection.console.warn("No SFTP config found");
            }
        }
        catch (error) {
            connection.console.error(`Failed to initialize SFTP: ${error}`);
        }
    }
    else {
        connection.console.error("SFTP requires a local workspace folder, but Zed did not provide one");
    }
});
connection.onDidChangeWatchedFiles((params) => {
    for (const change of params.changes) {
        queueChange((0, workspace_1.fileUriToPath)(change.uri), change.type === node_1.FileChangeType.Deleted ? "delete" : "upload");
    }
});
// Handle document save
documents.onDidSave(event => inOrder(async () => {
    if (!configManager) {
        return;
    }
    // The watcher already sees these saves; queueing here too collapses both into one upload.
    if (watching && configManager.shouldWatch((0, workspace_1.fileUriToPath)(event.document.uri))) {
        queueChange((0, workspace_1.fileUriToPath)(event.document.uri), "upload");
        return;
    }
    try {
        const loaded = await loadSftpClient();
        if (!loaded || !loaded.config?.uploadOnSave) {
            return;
        }
        const filePath = (0, workspace_1.fileUriToPath)(event.document.uri);
        if (!configManager.isInContext(filePath)) {
            connection.console.log(`File is outside context path: ${filePath}`);
            return;
        }
        if (configManager.shouldIgnore(filePath)) {
            connection.console.log(`Ignoring file: ${filePath}`);
            return;
        }
        connection.console.log(`Uploading file on save: ${filePath}`);
        await loaded.client.uploadFile(filePath);
        connection.window.showInformationMessage(`Uploaded: ${path.basename(filePath)}`);
    }
    catch (error) {
        connection.console.error(`Failed to upload file: ${error}`);
        connection.window.showErrorMessage(`Failed to upload: ${error}`);
    }
}));
connection.onCodeAction((params) => inOrder(async () => {
    if (!configManager) {
        return [];
    }
    try {
        const filePath = (0, workspace_1.fileUriToPath)(params.textDocument.uri);
        const relative = path.relative(workspaceFolder, filePath);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
            return [];
        const menuConfig = new config_1.ConfigManager(workspaceFolder);
        let config;
        try {
            config = await menuConfig.loadConfig(selectedProfile);
        }
        catch (error) {
            if (!selectedProfile)
                throw error;
            // A deleted or invalid active profile must never redirect a transfer.
            const fallback = await menuConfig.loadConfig();
            if (!fallback)
                return [];
            return [{
                    title: `SFTP: Restore ${fallback.defaultProfile ?? "base configuration"}`,
                    command: "sftp.switchProfile",
                    arguments: [null],
                }];
        }
        if (!config)
            return [];
        const switches = (0, commands_1.profileActions)(Object.keys(config.profiles ?? {}), selectedProfile ?? config.defaultProfile);
        if (!menuConfig.isInContext(filePath) || menuConfig.shouldIgnore(filePath))
            return switches;
        return [...(0, commands_1.createSftpCodeActions)(filePath), ...switches];
    }
    catch (error) {
        connection.console.warn(`Cannot provide SFTP actions: ${error}`);
        return [];
    }
}));
// Handle commands
connection.onExecuteCommand((params) => inOrder(async () => {
    if (!configManager) {
        connection.window.showErrorMessage("SFTP not configured");
        return;
    }
    try {
        if (params.command === "sftp.switchProfile") {
            const name = params.arguments?.[0];
            if (name !== null && (typeof name !== "string" || !name))
                throw new Error("Expected a profile name");
            const config = await configManager.loadConfig(name ?? undefined);
            if (!config)
                throw new Error("SFTP not configured");
            selectedProfile = name ?? undefined;
            connection.window.showInformationMessage(`Active SFTP profile: ${selectedProfile ?? config.defaultProfile ?? "base configuration"}`);
            return;
        }
        const loaded = await loadSftpClient();
        if (!loaded) {
            connection.window.showErrorMessage("SFTP not configured");
            return;
        }
        const client = loaded.client;
        switch (params.command) {
            case "sftp.upload":
                const uploadPath = (0, workspace_1.commandArgumentToPath)(params.arguments?.[0]);
                await client.uploadFile(uploadPath);
                connection.window.showInformationMessage(`Uploaded: ${path.basename(uploadPath)}`);
                break;
            case "sftp.download":
                const downloadPath = (0, workspace_1.commandArgumentToPath)(params.arguments?.[0]);
                await client.downloadFile(downloadPath);
                connection.window.showInformationMessage(`Downloaded: ${path.basename(downloadPath)}`);
                break;
            case "sftp.sync":
                await client.syncFolder(workspaceFolder);
                connection.window.showInformationMessage("Sync completed");
                break;
            case "sftp.uploadFolder":
                const uploadFolderPath = (0, workspace_1.commandArgumentToPath)(params.arguments?.[0]);
                await client.uploadFolder(uploadFolderPath);
                connection.window.showInformationMessage(`Uploaded folder: ${path.basename(uploadFolderPath)}`);
                break;
            case "sftp.downloadFolder":
                const downloadFolderPath = (0, workspace_1.commandArgumentToPath)(params.arguments?.[0]);
                await client.downloadFolder(downloadFolderPath);
                connection.window.showInformationMessage(`Downloaded folder: ${path.basename(downloadFolderPath)}`);
                break;
            case "sftp.reconnect":
                await client.reconnect();
                connection.window.showInformationMessage("SFTP connection restored");
                break;
            default:
                connection.window.showErrorMessage(`Unknown command: ${params.command}`);
        }
    }
    catch (error) {
        connection.console.error(`Command failed: ${error}`);
        connection.window.showErrorMessage(`Command failed: ${error}`);
    }
}));
// Make the text document manager listen on the connection
documents.listen(connection);
// Listen on the connection
connection.listen();
//# sourceMappingURL=index.js.map