import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { createJobs, validateThreadId, validateThreadRef } from "./jobs.mjs";

const require = createRequire(import.meta.url);
const randomId = () => `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const throwIfDeadlineExceeded = (deadlineAt) => {
  if (!deadlineAt || Date.now() < deadlineAt) return;
  const error = new Error("启动前处理超过安全时限；原会话未替换，任务会保留并在下次启动时重试。");
  error.code = "DEFERRED_DEADLINE";
  throw error;
};
const deferredPath = () => path.join(codexHome(), "session-image-slimmer", "deferred-job.json");
const DEFAULTS = {
  keepToolImages: 3,
  keepUserImages: 10,
  maxDimension: 1024,
  jpegQuality: 75,
  minCompressBytes: 30720,
};

const runProcess = (command, args, { timeout = 10000, env } = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, {
    windowsHide: true,
    env: env ? { ...process.env, ...env } : undefined,
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.kill();
    reject(new Error(`${command} timed out`));
  }, timeout);
  child.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  child.once("error", (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(error);
  });
  child.once("close", (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ code: code ?? -1, stdout, stderr });
  });
});

const sqlQuote = (value) => `'${String(value).replaceAll("'", "''")}'`;

const codexHome = () => process.env.CODEX_HOME
  || path.join(process.env.USERPROFILE || os.homedir(), ".codex");

const normalizePath = (value) => {
  let result = String(value || "").trim();
  if (result.startsWith("\\\\?\\UNC\\")) result = `\\\\${result.slice(8)}`;
  else if (result.startsWith("\\\\?\\")) result = result.slice(4);
  return result;
};

const findSqlite = async () => {
  const candidates = [
    process.env.SQLITE3_PATH,
    "sqlite3",
    path.join(process.env.CONDA_PREFIX || "", "Library", "bin", "sqlite3.exe"),
    "C:\\Softwares\\miniconda\\Library\\bin\\sqlite3.exe",
    path.join(os.homedir(), "miniconda3", "Library", "bin", "sqlite3.exe"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const result = await runProcess(candidate, ["-version"], { timeout: 3000 });
      if (result.code === 0) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("找不到 sqlite3 命令，无法维护 Codex 会话索引");
};

const sqliteJson = async (dbPath, sql) => {
  const sqlite = await findSqlite();
  const result = await runProcess(sqlite, [
    "-json",
    "-cmd",
    ".timeout 5000",
    dbPath,
    sql,
  ], { timeout: 12000 });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || "SQLite 查询失败");
  }
  try {
    return JSON.parse(result.stdout.trim() || "[]");
  } catch {
    throw new Error("SQLite 返回了无法解析的结果");
  }
};

const sqliteExec = async (dbPath, sql) => {
  const sqlite = await findSqlite();
  const result = await runProcess(sqlite, [
    "-cmd",
    ".timeout 5000",
    dbPath,
    sql,
  ], { timeout: 12000 });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || "SQLite 事务失败");
  }
};

const writeJsonAtomic = async (filePath, value) => {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomId()}.tmp`;
  try {
    const handle = await fsp.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temporary, filePath);
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
  }
};

const resolveRolloutPath = async (threadId) => {
  const stateDb = path.join(codexHome(), "state_5.sqlite");
  const rows = await sqliteJson(
    stateDb,
    `SELECT rollout_path FROM threads WHERE id = ${sqlQuote(threadId)} LIMIT 1;`,
  );
  const rolloutPath = normalizePath(rows?.[0]?.rollout_path);
  if (!rolloutPath) throw new Error("没有找到该会话的 rollout 文件");
  if (!fs.existsSync(rolloutPath)) throw new Error(`rollout 文件不存在：${rolloutPath}`);
  return rolloutPath;
};

const resolveThreadId = async (threadRef) => {
  const normalized = String(threadRef || "").trim().replace(/^local:/, "");
  validateThreadRef(normalized);
  if (!normalized.startsWith("client-new-thread:")) return normalized;

  const globalDb = path.join(codexHome(), ".codex-global-state.sqlite");
  if (fs.existsSync(globalDb)) {
    const bindingRows = await sqliteJson(
      globalDb,
      `SELECT value FROM settings WHERE key = 'client-thread-bindings-v1';`,
    );
    for (const row of bindingRows) {
      try {
        const map = JSON.parse(row.value || "{}");
        const mapped = map?.[normalized];
        if (typeof mapped === "string") {
          const cleaned = mapped.trim().replace(/^local:/, "");
          validateThreadId(cleaned);
          return cleaned;
        }
      } catch {
        // Try the next scope or fallback lookup.
      }
    }

    const reverseRows = await sqliteJson(
      globalDb,
      `SELECT key FROM settings WHERE key LIKE 'thread-client-id-v1:%' AND value = ${sqlQuote(JSON.stringify(normalized))} LIMIT 1;`,
    );
    const reverseKey = reverseRows?.[0]?.key;
    if (typeof reverseKey === "string") {
      try {
        const decoded = decodeURIComponent(reverseKey.slice("thread-client-id-v1:".length)).replace(/^local:/, "");
        validateThreadId(decoded);
        return decoded;
      } catch {
        // Fall through to the explicit unbound-thread message below.
      }
    }
  }

  throw new Error("该新建会话尚未生成本地记录，请先发送一条消息或切换会话后再试。");
};

const checkWriterLock = async (threadId) => {
  const lockPath = path.join(codexHome(), "thread-writer-locks", `${threadId}.lock`);
  if (!fs.existsSync(lockPath)) return;
  if (process.platform !== "win32") {
    throw new Error("检测到会话锁文件，但当前平台无法安全验证系统锁状态；为保护会话，本次未执行。");
  }

  const script = [
    "$ErrorActionPreference='Stop'",
    "$p=$env:CODEXPP_LOCK_PATH",
    "$code=0",
    "$f=[System.IO.File]::Open($p,[System.IO.FileMode]::Open,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)",
    "try { try { $f.Lock(0,1); $f.Unlock(0,1) } catch [System.IO.IOException] { $code=23 } } finally { $f.Dispose() }",
    "exit $code",
  ].join("; ");
  let result;
  try {
    result = await runProcess("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ], {
      timeout: 5000,
      env: { CODEXPP_LOCK_PATH: lockPath },
    });
  } catch {
    throw new Error("无法安全检查会话的系统锁状态；为保护会话，本次未执行。");
  }

  if (result.code === 0) return;
  if (result.code === 23) {
    const error = new Error("Codex 仍持有该会话的系统写入锁。");
    error.code = "THREAD_LOCKED";
    throw error;
  }
  throw new Error("无法安全检查会话的系统锁状态；为保护会话，本次未执行。");
};

const readLines = (filePath) => readline.createInterface({
  input: fs.createReadStream(filePath, { encoding: "utf8" }),
  crlfDelay: Infinity,
});

const isObject = (value) => value && typeof value === "object";
const isInputImage = (value) => isObject(value) && value.type === "input_image";

const setAt = (value, parts, next) => {
  if (!parts.length) return next;
  let current = value;
  for (let i = 0; i < parts.length - 1; i += 1) current = current[parts[i]];
  current[parts[parts.length - 1]] = next;
  return value;
};

const isBase64 = (value) => typeof value === "string"
  && value.length >= 32
  && value.length % 4 === 0
  && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

const parseDataUri = (value) => {
  if (typeof value !== "string") return null;
  const omittedPrefix = "[image omitted]";
  if (value.startsWith(omittedPrefix)) {
    const encoded = value.slice(omittedPrefix.length);
    if (!isBase64(encoded)) return null;
    const bytes = Buffer.from(encoded, "base64");
    return {
      bytes,
      mime: mimeFromBuffer(bytes),
      format: "omitted-prefix",
    };
  }
  const match = value.match(/data:([^;,]+)?;base64,([A-Za-z0-9+/=\r\n]+)$/s);
  if (!match) return null;
  try {
    return {
      bytes: Buffer.from(match[2], "base64"),
      mime: match[1] || "application/octet-stream",
      format: "data-uri",
    };
  } catch {
    return null;
  }
};

const mimeFromBuffer = (buffer) => {
  if (!buffer || buffer.length < 4) return "image/unknown";
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ) return "image/jpeg";
  if (buffer.subarray(0, 6).toString("ascii") === "GIF89a" || buffer.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/unknown";
};

const dimensionsFromBuffer = (buffer, mime = mimeFromBuffer(buffer)) => {
  try {
    if (mime === "image/png" && buffer.length >= 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (mime === "image/gif" && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (mime === "image/webp" && buffer.length >= 30) {
      const kind = buffer.subarray(12, 16).toString("ascii");
      if (kind === "VP8X") {
        return {
          width: 1 + buffer.readUIntLE(24, 3),
          height: 1 + buffer.readUIntLE(27, 3),
        };
      }
      if (kind === "VP8L") {
        const bits = buffer.readUInt32LE(21);
        return {
          width: 1 + (bits & 0x3fff),
          height: 1 + ((bits >>> 14) & 0x3fff),
        };
      }
    }
    if (mime === "image/jpeg" && buffer.length > 4) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        offset += 2;
        if (marker === 0xd8 || marker === 0xd9) continue;
        if (offset + 2 > buffer.length) break;
        const length = buffer.readUInt16BE(offset);
        if (length < 2 || offset + length > buffer.length) break;
        const isSof = (marker >= 0xc0 && marker <= 0xc3)
          || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb)
          || (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 < buffer.length) {
          return {
            height: buffer.readUInt16BE(offset + 3),
            width: buffer.readUInt16BE(offset + 5),
          };
        }
        offset += length;
      }
    }
  } catch {
    return null;
  }
  return null;
};

const findImageSource = async (item) => {
  const candidates = [];
  const addCandidate = (parts, value, formatHint = null) => {
    if (typeof value === "string") {
      const dataUri = parseDataUri(value);
      if (dataUri) {
        candidates.push({ parts, ...dataUri });
      } else if ((formatHint === "base64" || parts[0] === "image_url") && isBase64(value)) {
        candidates.push({
          parts,
          bytes: Buffer.from(value, "base64"),
          mime: "image/unknown",
          format: "base64",
        });
      } else if (value.startsWith("file://") || path.isAbsolute(value)) {
        candidates.push({ parts, filePath: normalizePath(value.replace(/^file:\/\//, "")) });
      }
    }
  };

  addCandidate(["image_url"], item.image_url);
  addCandidate(["image_data"], item.image_data, "base64");
  addCandidate(["base64"], item.base64, "base64");
  addCandidate(["data"], item.data, "base64");
  if (isObject(item.image_url)) {
    addCandidate(["image_url", "url"], item.image_url.url);
    addCandidate(["image_url", "data"], item.image_url.data, "base64");
    addCandidate(["image_url", "image_url"], item.image_url.image_url);
  }
  if (isObject(item.source)) {
    addCandidate(["source", "data"], item.source.data, "base64");
  } else {
    addCandidate(["source"], item.source, "base64");
  }

  for (const candidate of candidates) {
    if (candidate.bytes) {
      const mime = candidate.mime === "image/unknown" ? mimeFromBuffer(candidate.bytes) : candidate.mime;
      return {
        ...candidate,
        mime,
        originalBytes: candidate.bytes.length,
        dimensions: dimensionsFromBuffer(candidate.bytes, mime),
      };
    }
    if (candidate.filePath && fs.existsSync(candidate.filePath)) {
      const bytes = await fsp.readFile(candidate.filePath);
      const mime = mimeFromBuffer(bytes);
      return {
        ...candidate,
        bytes,
        mime,
        originalBytes: bytes.length,
        dimensions: dimensionsFromBuffer(bytes, mime),
        format: "data-uri",
      };
    }
  }
  return {
    parts: ["image_url"],
    bytes: null,
    mime: typeof item.image_url === "string" && item.image_url.startsWith("data:")
      ? "image/unknown"
      : "image/unknown",
    originalBytes: null,
    dimensions: null,
    format: "unavailable",
  };
};

const walkImages = (value, parts, output) => {
  if (isInputImage(value)) {
    output.push({ value, parts });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walkImages(entry, parts.concat(index), output));
    return;
  }
  if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      walkImages(entry, parts.concat(key), output);
    }
  }
};

const imagesInRecord = (record) => {
  if (!isObject(record) || record.type !== "response_item" || !isObject(record.payload)) return [];
  const payload = record.payload;
  const found = [];
  if (payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
    for (let index = 0; index < payload.content.length; index += 1) {
      const item = payload.content[index];
      const local = [];
      walkImages(item, ["payload", "content", index], local);
      for (const image of local) found.push({
        ...image,
        category: "user",
        contentIndex: index,
      });
    }
  } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
    walkImages(payload.output, ["payload", "output"], found);
    for (const image of found) image.category = "tool";
  }
  return found;
};

const imageKey = (lineNo, localIndex) => `${lineNo}:${localIndex}`;

const mergeOptions = (options = {}) => ({
  keepToolImages: Math.max(0, Math.min(20, Math.trunc(Number(options.keepToolImages ?? DEFAULTS.keepToolImages)))),
  keepUserImages: Math.max(-1, Math.min(100, Math.trunc(Number(options.keepUserImages ?? DEFAULTS.keepUserImages)))),
  maxDimension: Math.max(64, Math.trunc(Number(options.maxDimension ?? DEFAULTS.maxDimension))),
  jpegQuality: Math.max(1, Math.min(100, Math.trunc(Number(options.jpegQuality ?? DEFAULTS.jpegQuality)))),
  minCompressBytes: Math.max(0, Math.trunc(Number(options.minCompressBytes ?? DEFAULTS.minCompressBytes))),
});

let sharpPromise;
const loadSharp = async () => {
  if (!sharpPromise) {
    sharpPromise = (async () => {
      const candidates = [
        "sharp",
        path.join(process.env.CODEX_RUNTIME_DIR || "", "dependencies", "node", "node_modules", "sharp"),
        path.join(os.homedir(), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "node", "node_modules", "sharp"),
      ].filter(Boolean);
      let lastError;
      for (const candidate of candidates) {
        try {
          return candidate === "sharp" ? require(candidate) : require(candidate);
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error("找不到 sharp");
    })();
  }
  return sharpPromise;
};

const compressImage = async (source, options) => {
  const sharp = await loadSharp();
  const result = await sharp(source.bytes, { failOn: "none" })
    .resize({
      width: options.maxDimension,
      height: options.maxDimension,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: options.jpegQuality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return result;
};

const encodeSource = (source, encoded) => {
  const base64 = encoded.toString("base64");
  if (source.format === "base64") return base64;
  return `data:image/jpeg;base64,${base64}`;
};

const encodeCompressedSource = (source, encoded) => {
  const base64 = encoded.toString("base64");
  if (source.format === "base64") return base64;
  return `data:image/jpeg;base64,${base64}`;
};

const formatBytes = (value) => {
  if (!Number.isFinite(value)) return "unknown size";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
};

const encodeCompressedData = (source, encoded) => {
  const base64 = encoded.toString("base64");
  if (source.format === "base64") return base64;
  return "data:image/jpeg;base64," + base64;
};

const placeholder = (image) => {
  const label = image.category === "tool" ? "tool" : "user";
  const mime = image.source?.mime || "image/unknown";
  const dimensions = image.source?.dimensions
    ? `${image.source.dimensions.width}x${image.source.dimensions.height}`
    : "unknown dimensions";
  return {
    type: "input_text",
    text: `[Historical ${label} image omitted during session slimming: ${mime}, ${dimensions}, original ${formatBytes(image.source?.originalBytes)}]`,
  };
};

const encodeCompressedDataUri = (source, encoded) => {
  const base64 = encoded.toString("base64");
  if (source.format === "base64") return base64;
  if (source.format === "omitted-prefix") return `[image omitted]${base64}`;
  return ["data:", "image/jpeg;base64,", base64].join("");
};

const markPlan = async (filePath, options, deadlineAt) => {
  const images = [];
  let lineNo = 0;
  for await (const line of readLines(filePath)) {
    lineNo += 1;
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const found = imagesInRecord(record);
    for (let localIndex = 0; localIndex < found.length; localIndex += 1) {
      throwIfDeadlineExceeded(deadlineAt);
      const item = found[localIndex];
      const source = await findImageSource(item.value);
      images.push({
        ...item,
        lineNo,
        localIndex,
        key: imageKey(lineNo, localIndex),
        ordinal: Number.isSafeInteger(record.ordinal) ? record.ordinal : null,
        timestamp: typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp))
          ? new Date(record.timestamp).toISOString() : null,
        source,
      });
    }
  }

  const byCategory = (category) => images.filter((image) => image.category === category);
  const plan = new Map();
  let failedCount = 0;
  let skippedSmallImages = 0;
  let imagesToCompress = 0;
  let unavailableImages = 0;

  const planCategory = async (category, keepCount) => {
    const group = byCategory(category);
    const keep = keepCount < 0 ? group.length : Math.min(group.length, keepCount);
    for (let index = 0; index < group.length; index += 1) {
      const image = group[index];
      const retained = index >= group.length - keep;
      if (!retained) {
        plan.set(image.key, { action: "omit", image });
        continue;
      }
      const source = image.source;
      if (!source.bytes) {
        unavailableImages += 1;
        continue;
      }
      if (source.originalBytes < options.minCompressBytes) {
        skippedSmallImages += 1;
        continue;
      }
      const dimensions = source.dimensions;
      const alreadySlim = source.mime === "image/jpeg"
        && dimensions
        && dimensions.width <= options.maxDimension
        && dimensions.height <= options.maxDimension;
      if (alreadySlim) continue;
      imagesToCompress += 1;
      try {
        const { data: compressed, info } = await compressImage(source, options);
        throwIfDeadlineExceeded(deadlineAt);
        if (compressed.length < source.bytes.length) {
          plan.set(image.key, {
            action: "compress",
            image,
            encoded: compressed,
            dimensions: { width: info.width, height: info.height },
          });
        }
      } catch {
        failedCount += 1;
      }
    }
    return { total: group.length, kept: keep, omitted: Math.max(0, group.length - keep) };
  };

  const toolSummary = await planCategory("tool", options.keepToolImages);
  const userSummary = await planCategory("user", options.keepUserImages);
  return {
    images,
    plan,
    failedCount,
    skippedSmallImages,
    imagesToCompress,
    unavailableImages,
    toolSummary,
    userSummary,
  };
};

const applyUserMetadata = (record, image) => {
  if (image.category !== "user" || !Number.isInteger(image.contentIndex)) return;
  const content = record?.payload?.content;
  const kinds = record?.payload?.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (!Array.isArray(content) || !Array.isArray(kinds)) return;
  if (kinds.length === content.length && image.contentIndex < kinds.length) {
    kinds[image.contentIndex] = "user.text";
  }
};

const imageDetail = ({ image, action, encoded, dimensions }) => ({
  line: image.lineNo,
  index: image.localIndex + 1,
  ordinal: image.ordinal,
  timestamp: image.timestamp,
  category: image.category,
  action,
  beforeBytes: image.source.originalBytes,
  beforeDimensions: image.source.dimensions,
  beforeMime: /^image\/[a-z0-9.+-]{1,32}$/i.test(image.source.mime) ? image.source.mime : null,
  afterBytes: encoded?.length ?? null,
  afterDimensions: dimensions ?? null,
  afterMime: encoded ? "image/jpeg" : null,
});

const applyPlan = (record, lineNo, plan, stats) => {
  const found = imagesInRecord(record);
  let changed = false;
  for (let localIndex = 0; localIndex < found.length; localIndex += 1) {
    const image = found[localIndex];
    const decision = plan.get(imageKey(lineNo, localIndex));
    if (!decision) continue;
    if (decision.action === "omit") {
      setAt(record, image.parts, placeholder(decision.image));
      applyUserMetadata(record, decision.image);
      stats[decision.image.category === "tool" ? "toolImagesOmitted" : "userImagesOmitted"] += 1;
      stats.images?.push(imageDetail(decision));
      changed = true;
      continue;
    }
    if (decision.action === "compress") {
      const source = decision.image.source;
      const destination = encodeCompressedDataUri(source, decision.encoded);
      setAt(record, decision.image.parts.concat(source.parts), destination);
      stats[decision.image.category === "tool" ? "toolImagesCompressed" : "userImagesCompressed"] += 1;
      stats.images?.push(imageDetail(decision));
      changed = true;
    }
  }
  return changed;
};

const writeSlimmedFile = async (filePath, plan, stats, beforeReplace, temporaryPath, deadlineAt) => {
  const directory = path.dirname(filePath);
  const temporary = temporaryPath || path.join(directory, `.${path.basename(filePath)}.${randomId()}.tmp`);
  if (fs.existsSync(temporary)) throw new Error("发现未完成的临时文件；为保护会话，本次未执行。");
  const input = readLines(filePath);
  const output = fs.createWriteStream(temporary, { encoding: "utf8", flags: "wx" });
  const outputFinished = new Promise((resolve, reject) => {
    output.once("finish", resolve);
    output.once("error", reject);
  });
  outputFinished.catch(() => {});
  const handleClosed = new Promise((resolve) => output.once("close", resolve));
  const changedLines = new Set([...plan.values()].map(({ image }) => image.lineNo));
  let lineNo = 0;
  try {
    for await (const line of input) {
      throwIfDeadlineExceeded(deadlineAt);
      lineNo += 1;
      let outputLine = line;
      if (changedLines.has(lineNo)) {
        const record = JSON.parse(line);
        if (!applyPlan(record, lineNo, plan, stats)) throw new Error("会话内容已变动，请重新扫描。");
        outputLine = JSON.stringify(record);
      }
      if (!output.write(`${outputLine}\n`)) {
        await new Promise((resolve, reject) => {
          const drain = () => { output.off("error", fail); resolve(); };
          const fail = (error) => { output.off("drain", drain); reject(error); };
          output.once("drain", drain);
          output.once("error", fail);
          if (output.errored) fail(output.errored);
        });
      }
    }
    throwIfDeadlineExceeded(deadlineAt);
    output.end();
    await outputFinished;
    await handleClosed;

    const handle = await fsp.open(temporary, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeReplace();
    throwIfDeadlineExceeded(deadlineAt);
    const { size } = await fsp.stat(temporary);
    throwIfDeadlineExceeded(deadlineAt);
    await fsp.rename(temporary, filePath);
    return size;
  } catch (error) {
    output.destroy();
    await handleClosed;
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
};

const clearProjectionCache = async (threadId) => {
  const historyDb = path.join(codexHome(), "thread_history_1.sqlite");
  const id = sqlQuote(threadId);
  await sqliteExec(historyDb, [
    "BEGIN IMMEDIATE;",
    `DELETE FROM thread_turns WHERE thread_id = ${id};`,
    `DELETE FROM thread_items WHERE thread_id = ${id};`,
    `DELETE FROM thread_realtime_items WHERE thread_id = ${id};`,
    `DELETE FROM thread_history_projection_state WHERE thread_id = ${id};`,
    "COMMIT;",
  ].join("\n"));
};

const fileVersion = ({ size, mtimeMs, ctimeMs, ino }) => [size, mtimeMs, ctimeMs, ino].join(":");

const inspectThread = async ({ threadId, options }, phase = () => {}) => {
  threadId = await resolveThreadId(threadId);
  try {
    await checkWriterLock(threadId);
  } catch (error) {
    if (error.code !== "THREAD_LOCKED") throw error;
    return {
      canDefer: true,
      deferred: true,
      message: "此会话仍由 Codex 加载，当前无法安全预览。确认后会在下次启动前扫描当时保存的版本并执行瘦身。",
    };
  }
  const filePath = await resolveRolloutPath(threadId);
  const original = await fsp.stat(filePath);
  const merged = mergeOptions(options);
  phase("scanning");
  const plan = await markPlan(filePath, merged);
  const version = fileVersion(original);
  if (fileVersion(await fsp.stat(filePath)) !== version) {
    throw new Error("扫描期间会话文件发生变化，请重新扫描。");
  }
  const beforeBytes = original.size;
  const canSlim = plan.plan.size > 0;
  return {
    canSlim,
    message: canSlim ? undefined : "当前会话无需瘦身",
    version,
    beforeBytes,
    toolImages: plan.toolSummary.total,
    toolImagesKept: plan.toolSummary.kept,
    toolImagesToOmit: plan.toolSummary.omitted,
    userImages: plan.userSummary.total,
    userImagesKept: plan.userSummary.kept,
    userImagesToOmit: plan.userSummary.omitted,
    imagesToCompress: [...plan.plan.values()].filter(({ action }) => action === "compress").length,
    skippedSmallImages: plan.skippedSmallImages,
    unavailableImages: plan.unavailableImages,
    failedCount: plan.failedCount,
    images: [...plan.plan.values()].map(imageDetail).sort((a, b) => a.line - b.line || a.index - b.index),
  };
};

const queueDeferredThread = async ({ id, threadId, requestedThreadId, title, options, startedAt }) => {
  threadId = await resolveThreadId(threadId);
  validateThreadId(threadId);
  const filePath = deferredPath();
  let existing;
  try {
    existing = JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("无法读取已有的延迟瘦身任务；未覆盖该任务。");
  }
  if (existing && !["done", "noop", "failed", "cancelled"].includes(existing.status)) {
    throw new Error("已有一个延迟瘦身任务尚未结束，请先完成或取消它。");
  }
  const deferred = {
    schemaVersion: 1,
    id,
    threadId,
    requestedThreadId,
    title: typeof title === "string" ? title.slice(0, 90) : "",
    options: mergeOptions(options),
    status: "queued",
    message: "已排队；请完全退出 Codex，再通过 Codex++ 启动 Codex。",
    startedAt,
    queuedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(filePath, deferred);
  return { deferred: true, message: deferred.message };
};

const slimThread = async ({ threadId, options, expectedVersion, jobId, deadlineAt }, phase = () => {}) => {
  threadId = await resolveThreadId(threadId);
  await checkWriterLock(threadId);
  const filePath = await resolveRolloutPath(threadId);
  const merged = mergeOptions(options);
  const originalStat = await fsp.stat(filePath);
  if (expectedVersion && expectedVersion !== fileVersion(originalStat)) {
    throw new Error("预览之后会话文件发生变化，请重新扫描并确认。");
  }
  phase("preparing");
  const plan = await markPlan(filePath, merged, deadlineAt);
  throwIfDeadlineExceeded(deadlineAt);
  if (!plan.plan.size) return { noop: true, beforeBytes: originalStat.size, afterBytes: originalStat.size, images: [], failedCount: plan.failedCount };
  const scannedStat = await fsp.stat(filePath);
  if (scannedStat.size !== originalStat.size || scannedStat.mtimeMs !== originalStat.mtimeMs) {
    throw new Error("扫描期间会话文件发生变化，请停止请求后重试");
  }

  const stats = {
    beforeBytes: originalStat.size,
    afterBytes: 0,
    toolImagesCompressed: 0,
    toolImagesOmitted: 0,
    userImagesCompressed: 0,
    userImagesOmitted: 0,
    skippedSmallImages: plan.skippedSmallImages,
    failedCount: plan.failedCount,
    images: [],
  };
  phase("writing");
  const temporaryPath = jobId
    ? path.join(path.dirname(filePath), `.${path.basename(filePath)}.session-image-slimmer-${jobId}.tmp`)
    : undefined;
  stats.afterBytes = await writeSlimmedFile(filePath, plan.plan, stats, async () => {
    await checkWriterLock(threadId);
    const current = await fsp.stat(filePath);
    if (current.size !== originalStat.size || current.mtimeMs !== originalStat.mtimeMs) {
      throw new Error("会话文件已被更新，已取消替换");
    }
    phase("committing");
    await clearProjectionCache(threadId);
    await checkWriterLock(threadId);
    const beforeRename = await fsp.stat(filePath);
    if (beforeRename.size !== originalStat.size || beforeRename.mtimeMs !== originalStat.mtimeMs) {
      throw new Error("会话文件已被更新，已取消替换");
    }
  }, temporaryPath, deadlineAt);

  return {
    ...stats,
    noop: false,
  };
};

const runDeferredThread = async ({ id, threadId, options, deadlineAt = Date.now() + 22_000 }, phase = () => {}) => {
  if (typeof id !== "string" || !UUID.test(id)) throw new Error("延迟任务编号无效，已取消处理。");
  const canonicalId = await resolveThreadId(threadId);
  await checkWriterLock(canonicalId);
  const filePath = await resolveRolloutPath(canonicalId);
  const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.session-image-slimmer-${id}.tmp`);
  try {
    const temporaryStat = await fsp.stat(temporaryPath);
    if (Date.now() - temporaryStat.mtimeMs < 45_000) {
      const error = new Error("上次启动前处理留下了仍较新的临时文件；为保护会话，本次跳过。请关闭 Codex 后再次启动重试。");
      error.code = "DEFERRED_TEMP_RECENT";
      throw error;
    }
    await fsp.rm(temporaryPath, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  throwIfDeadlineExceeded(deadlineAt);
  return slimThread({ threadId: canonicalId, options, jobId: id, deadlineAt }, phase);
};

export default ({ dataDir, emit, log }) => createJobs({
  dataDir,
  deferredPath: deferredPath(),
  emit,
  log,
  resolveThreadId,
  inspectThread,
  slimThread,
  queueDeferredThread,
});

export { checkWriterLock, markPlan, mergeOptions, resolveThreadId, runDeferredThread, writeSlimmedFile };
