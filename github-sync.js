/**
 * github-sync.js — Módulo de sincronización bidireccional con GitHub REST API
 * para Casa Amaren (/data/*.json).
 *
 * - Credenciales guardadas únicamente en localStorage del navegador (sin tokens en código).
 * - Lectura con cache-busting (?t=Date.now()) para evitar caché en GitHub Pages.
 * - Escritura con GET (sha) + PUT (commit automático) sobre /repos/{owner}/{repo}/contents/{path}.
 * - Detección de conflictos HTTP 409 Conflict cuando un agente actualiza un archivo en paralelo.
 */
(function (global) {
  "use strict";

  const STORAGE_KEY = "ca_github_sync_cfg_v1";
  const DEFAULT_CFG = {
    owner: "paubujrodriguez",
    repo: "amaren",
    branch: "main",
    token: ""
  };

  const shaCache = {};

  function getConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_CFG };
      const parsed = JSON.parse(raw);
      return {
        owner: (parsed.owner || DEFAULT_CFG.owner).trim(),
        repo: (parsed.repo || DEFAULT_CFG.repo).trim(),
        branch: (parsed.branch || DEFAULT_CFG.branch).trim(),
        token: (parsed.token || "").trim()
      };
    } catch {
      return { ...DEFAULT_CFG };
    }
  }

  function saveConfig(partial) {
    const current = getConfig();
    const next = {
      owner: (partial.owner !== undefined ? partial.owner : current.owner).trim() || DEFAULT_CFG.owner,
      repo: (partial.repo !== undefined ? partial.repo : current.repo).trim() || DEFAULT_CFG.repo,
      branch: (partial.branch !== undefined ? partial.branch : current.branch).trim() || DEFAULT_CFG.branch,
      token: (partial.token !== undefined ? partial.token : current.token).trim()
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    return next;
  }

  function clearToken() {
    const cfg = getConfig();
    cfg.token = "";
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    return cfg;
  }

  function hasToken() {
    return Boolean(getConfig().token);
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToUtf8(b64) {
    const clean = b64.replace(/\s+/g, "");
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  function contentsUrl(path, includeRef) {
    const cfg = getConfig();
    const cleanPath = path.replace(/^\/+/, "");
    const base = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${cleanPath}`;
    if (!includeRef) return base;
    return `${base}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  }

  function apiHeaders(token) {
    const headers = {
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  async function fetchFromGitHubApi(path) {
    const cfg = getConfig();
    const res = await fetch(contentsUrl(path, true), {
      method: "GET",
      headers: apiHeaders(cfg.token),
      cache: "no-store"
    });
    if (!res.ok) {
      const err = new Error(`GitHub API GET ${path} falló (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    const payload = await res.json();
    if (payload.sha) {
      shaCache[path] = payload.sha;
    }
    const text = base64ToUtf8(payload.content || "");
    return {
      data: JSON.parse(text),
      sha: payload.sha,
      source: "github-api"
    };
  }

  async function fetchFromStatic(path) {
    const cleanPath = path.replace(/^\/+/, "");
    const url = `./${cleanPath}?t=${Date.now()}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) {
      const err = new Error(`No se pudo cargar ${cleanPath} (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return {
      data: await res.json(),
      sha: shaCache[path] || null,
      source: "static"
    };
  }

  /**
   * Carga un JSON desde GitHub API (si hay token, para obtener el SHA exacto y datos
   * sin demora de CDN) o desde el hosting estático con ?t=${Date.now()}.
   */
  async function loadJson(path) {
    const cfg = getConfig();
    if (cfg.token) {
      try {
        return await fetchFromGitHubApi(path);
      } catch (apiErr) {
        if (apiErr.status === 401 || apiErr.status === 403) {
          console.warn(`[GitHubSync] Token sin acceso o inválido en ${path}, usando lectura estática.`);
        }
        return await fetchFromStatic(path);
      }
    }
    return await fetchFromStatic(path);
  }

  async function getRemoteSha(path) {
    const cfg = getConfig();
    const res = await fetch(contentsUrl(path, true), {
      method: "GET",
      headers: apiHeaders(cfg.token),
      cache: "no-store"
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`Error al leer SHA de ${path} (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    const payload = await res.json();
    if (payload.sha) shaCache[path] = payload.sha;
    return payload.sha || null;
  }

  /**
   * Guarda un archivo JSON en el repositorio vía PUT /contents/{path}.
   * Usa el SHA cargado en memoria para detectar conflictos reales (HTTP 409).
   */
  async function saveJson(path, dataObj, commitMessage) {
    const cfg = getConfig();
    if (!cfg.token) {
      const err = new Error("Modo solo lectura: añade tu GitHub Personal Access Token en Configuración / Sync.");
      err.code = "NO_TOKEN";
      throw err;
    }

    let sha = shaCache[path];
    if (!sha) {
      sha = await getRemoteSha(path);
    }

    const prettyJson = JSON.stringify(dataObj, null, 2) + "\n";
    const body = {
      message: commitMessage || `Web sync: actualizar ${path}`,
      content: utf8ToBase64(prettyJson),
      branch: cfg.branch
    };
    if (sha) {
      body.sha = sha;
    }

    const res = await fetch(contentsUrl(path, false), {
      method: "PUT",
      headers: {
        ...apiHeaders(cfg.token),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (res.status === 409 || res.status === 422) {
      let detail = "";
      try {
        const j = await res.json();
        detail = j.message || "";
      } catch {}
      const err = new Error(
        `Conflicto de versión (HTTP ${res.status}) en ${path}: un agente o proceso actualizó este archivo mientras tenías el panel abierto. Recarga los datos antes de guardar para no sobrescribir cambios.${detail ? " (" + detail + ")" : ""}`
      );
      err.status = 409;
      err.code = "CONFLICT_409";
      err.path = path;
      throw err;
    }

    if (res.status === 401 || res.status === 403) {
      const err = new Error(
        `Permiso denegado (HTTP ${res.status}): verifica que tu Fine-Grained PAT tenga permiso "Contents: Read & Write" en ${cfg.owner}/${cfg.repo}.`
      );
      err.status = res.status;
      err.code = "AUTH_ERROR";
      throw err;
    }

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.message) msg = `${msg} · ${j.message}`;
      } catch {}
      const err = new Error(`Error al guardar ${path}: ${msg}`);
      err.status = res.status;
      throw err;
    }

    const result = await res.json();
    if (result && result.content && result.content.sha) {
      shaCache[path] = result.content.sha;
    }
    return {
      path,
      sha: shaCache[path],
      commitSha: result && result.commit ? result.commit.sha : null,
      commitUrl: result && result.commit ? result.commit.html_url : null
    };
  }

  /**
   * Comprueba conectividad y permisos de lectura sobre el repo con la configuración actual.
   */
  async function testConnection() {
    const cfg = getConfig();
    if (!cfg.token) {
      return { ok: false, message: "Introduce un Personal Access Token para probar la conexión." };
    }
    const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`, {
      method: "GET",
      headers: apiHeaders(cfg.token),
      cache: "no-store"
    });
    if (!res.ok) {
      return { ok: false, message: `Error HTTP ${res.status}: revisa owner/repo o el token.` };
    }
    const repoInfo = await res.json();
    const canPush = Boolean(repoInfo.permissions && repoInfo.permissions.push);
    return {
      ok: true,
      canPush,
      message: canPush
        ? `Conectado a ${repoInfo.full_name} con permisos de escritura ✓`
        : `Conectado a ${repoInfo.full_name}, pero el token solo tiene lectura (activa Contents: Read & Write).`
    };
  }

  function resetShaCache() {
    Object.keys(shaCache).forEach(k => delete shaCache[k]);
  }

  global.GitHubSync = {
    DEFAULT_CFG,
    getConfig,
    saveConfig,
    clearToken,
    hasToken,
    loadJson,
    saveJson,
    testConnection,
    resetShaCache
  };
})(window);
