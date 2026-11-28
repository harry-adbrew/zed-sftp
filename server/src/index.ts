import {
	createConnection,
	TextDocuments,
	ProposedFeatures,
	InitializeParams,
	TextDocumentSyncKind,
	InitializeResult,
	ExecuteCommandParams,
	CodeActionParams,
	DidChangeWatchedFilesNotification,
	FileChangeType,
} from "vscode-languageserver/node";

import { TextDocument } from "vscode-languageserver-textdocument";
import * as fs from "fs";
import * as path from "path";
import { SftpClient } from "./sftp-client";
import { ConfigManager, SftpConfig } from "./config";
import { createSftpCodeActions, profileActions, SFTP_COMMANDS } from "./commands";
import { commandArgumentToPath, fileUriToPath, getWorkspaceFolder } from "./workspace";

// Add error handlers
process.on("uncaughtException", (error) => {
	console.error("Uncaught Exception:", error);
	process.exit(1);
});

process.on("unhandledRejection", (reason, promise) => {
	console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

// Create a connection for the server
const connection = createConnection(ProposedFeatures.all);

// Create a simple text document manager
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

let workspaceFolder: string | undefined;
let configManager: ConfigManager | undefined;
let sftpClient: SftpClient | undefined;

let selectedProfile: string | undefined;
let canWatchFiles = false;
let watching = false;

// Keep the active connection and path mappings stable for the duration of a transfer.
let pending = Promise.resolve();
function inOrder<T>(operation: () => Promise<T>): Promise<T> {
	const result = pending.then(operation);
	pending = result.then(() => {}, () => {});
	return result;
}

// Debounced so a branch switch or pull reaches the server as one staged batch.
const changes = new Map<string, "upload" | "delete">();
let flushTimer: NodeJS.Timeout | undefined;

function queueChange(filePath: string, kind: "upload" | "delete"): void {
	changes.set(filePath, kind);
	clearTimeout(flushTimer);
	flushTimer = setTimeout(() => void inOrder(flushChanges), 1000);
}

async function flushChanges(): Promise<void> {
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
		const uploads: string[] = [];
		const deletes: string[] = [];
		for (const [filePath, kind] of batch) {
			if (!configManager.isInContext(filePath) || configManager.shouldIgnore(filePath) || !configManager.shouldWatch(filePath)) {
				continue;
			}
			if (kind === "delete") {
				if (config.watcher?.autoDelete) deletes.push(filePath);
			} else if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
				uploads.push(filePath);
			}
		}
		const total = uploads.length + deletes.length;
		if (total === 0) {
			return;
		}

		try {
			await client.syncBatch(uploads, deletes);
		} catch (error) {
			// Keep failed paths queued so the next change retries them, unless a newer event replaced them.
			for (const filePath of uploads) if (!changes.has(filePath)) changes.set(filePath, "upload");
			for (const filePath of deletes) if (!changes.has(filePath)) changes.set(filePath, "delete");
			connection.console.error(`Sync failed: ${error}`);
			connection.window.showErrorMessage(`Sync failed: ${error} (${total} files will retry on the next change)`);
			return;
		}

		connection.window.showInformationMessage(
			total === 1 ? `Synced: ${path.basename(uploads[0] ?? deletes[0])}` : `Synced ${total} files`,
		);

		const command = config.watcher?.postSyncCommand;
		if (total > 1 && command) {
			connection.console.log(`Running post-sync command: ${command}`);
			const output = await client.runRemoteCommand(command);
			if (output.trim()) connection.console.log(output.trim());
		}
	} catch (error) {
		connection.console.error(`Sync failed: ${error}`);
		connection.window.showErrorMessage(`Sync failed: ${error}`);
	}
}

async function loadSftpClient(): Promise<{ config: SftpConfig; client: SftpClient } | null> {
	if (!configManager) {
		return null;
	}

	const config = await configManager.loadConfig(selectedProfile);
	if (!config) {
		return null;
	}

	if (!sftpClient) {
		sftpClient = new SftpClient(config, connection, configManager);
	} else {
		await sftpClient.updateConfig(config);
	}

	return { config, client: sftpClient };
}

connection.onInitialize((params: InitializeParams) => {
	workspaceFolder = getWorkspaceFolder(params);
	canWatchFiles = params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration === true;

	const result: InitializeResult = {
		capabilities: {
			textDocumentSync: {
				openClose: true,
				change: TextDocumentSyncKind.Full,
				save: {
					includeText: false,
				},
			},
			codeActionProvider: true,
			executeCommandProvider: {
				commands: [...SFTP_COMMANDS],
			},
		},
	};

	return result;
});

connection.onInitialized(async () => {
	connection.console.log("SFTP Language Server initialized");

	if (workspaceFolder) {
		try {
			configManager = new ConfigManager(workspaceFolder);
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
						await connection.client.register(DidChangeWatchedFilesNotification.type, {
							watchers: [{ globPattern: "**/*" }],
						});
						watching = true;
						connection.console.log("File watcher is enabled");
					} else {
						connection.console.warn("watcher.autoUpload is set, but the editor does not support file watching");
					}
				}
			} else {
				connection.console.warn("No SFTP config found");
			}
		} catch (error) {
			connection.console.error(`Failed to initialize SFTP: ${error}`);
		}
	} else {
		connection.console.error("SFTP requires a local workspace folder, but Zed did not provide one");
	}
});

connection.onDidChangeWatchedFiles((params) => {
	for (const change of params.changes) {
		queueChange(fileUriToPath(change.uri), change.type === FileChangeType.Deleted ? "delete" : "upload");
	}
});

// Handle document save
documents.onDidSave(event => inOrder(async () => {
	if (!configManager) {
		return;
	}

	// The watcher already sees these saves; queueing here too collapses both into one upload.
	if (watching && configManager.shouldWatch(fileUriToPath(event.document.uri))) {
		queueChange(fileUriToPath(event.document.uri), "upload");
		return;
	}

	try {
		const loaded = await loadSftpClient();
		if (!loaded || !loaded.config?.uploadOnSave) {
			return;
		}

		const filePath = fileUriToPath(event.document.uri);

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
	} catch (error) {
		connection.console.error(`Failed to upload file: ${error}`);
		connection.window.showErrorMessage(`Failed to upload: ${error}`);
	}
}));

connection.onCodeAction((params: CodeActionParams) => inOrder(async () => {
	if (!configManager) {
		return [];
	}

	try {
		const filePath = fileUriToPath(params.textDocument.uri);
		const relative = path.relative(workspaceFolder!, filePath);
		if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return [];

		const menuConfig = new ConfigManager(workspaceFolder!);
		let config;
		try {
			config = await menuConfig.loadConfig(selectedProfile);
		} catch (error) {
			if (!selectedProfile) throw error;
			// A deleted or invalid active profile must never redirect a transfer.
			const fallback = await menuConfig.loadConfig();
			if (!fallback) return [];
			return [{
				title: `SFTP: Restore ${fallback.defaultProfile ?? "base configuration"}`,
				command: "sftp.switchProfile",
				arguments: [null],
			}];
		}
		if (!config) return [];
		const switches = profileActions(Object.keys(config.profiles ?? {}), selectedProfile ?? config.defaultProfile);
		if (!menuConfig.isInContext(filePath) || menuConfig.shouldIgnore(filePath)) return switches;

		return [...createSftpCodeActions(filePath), ...switches];
	} catch (error) {
		connection.console.warn(`Cannot provide SFTP actions: ${error}`);
		return [];
	}
}));

// Handle commands
connection.onExecuteCommand((params: ExecuteCommandParams) => inOrder(async () => {
	if (!configManager) {
		connection.window.showErrorMessage("SFTP not configured");
		return;
	}

	try {
		if (params.command === "sftp.switchProfile") {
			const name = params.arguments?.[0];
			if (name !== null && (typeof name !== "string" || !name)) throw new Error("Expected a profile name");
			const config = await configManager.loadConfig(name ?? undefined);
			if (!config) throw new Error("SFTP not configured");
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
				const uploadPath = commandArgumentToPath(params.arguments?.[0]);
				await client.uploadFile(uploadPath);
				connection.window.showInformationMessage(`Uploaded: ${path.basename(uploadPath)}`);
				break;

			case "sftp.download":
				const downloadPath = commandArgumentToPath(params.arguments?.[0]);
				await client.downloadFile(downloadPath);
				connection.window.showInformationMessage(`Downloaded: ${path.basename(downloadPath)}`);
				break;

			case "sftp.sync":
				await client.syncFolder(workspaceFolder!);
				connection.window.showInformationMessage("Sync completed");
				break;

			case "sftp.uploadFolder":
				const uploadFolderPath = commandArgumentToPath(params.arguments?.[0]);
				await client.uploadFolder(uploadFolderPath);
				connection.window.showInformationMessage(`Uploaded folder: ${path.basename(uploadFolderPath)}`);
				break;

			case "sftp.downloadFolder":
				const downloadFolderPath = commandArgumentToPath(params.arguments?.[0]);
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
	} catch (error) {
		connection.console.error(`Command failed: ${error}`);
		connection.window.showErrorMessage(`Command failed: ${error}`);
	}
}));

// Make the text document manager listen on the connection
documents.listen(connection);

// Listen on the connection
connection.listen();
