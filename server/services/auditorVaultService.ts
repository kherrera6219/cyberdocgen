/**
 * Interactive Auditor Vault Export Service
 *
 * Generates a self-contained, zero-dependency HTML/JS auditor review package
 * containing the compliance document, linked evidence SHA-256 hashes,
 * executive signature records, and an in-browser review workbench.
 *
 * Note: This HTML export is NOT encrypted unless wrapped by an external encryption layer.
 * All dynamic interpolations are strictly HTML-escaped, DOM rendering uses safe
 * createElement/textContent/addEventListener APIs, and a strict CSP is embedded.
 */

import crypto from "crypto";
import type { CryptographicSignatureManifest } from "./webauthnSignoffService";

export interface VaultEvidenceItem {
  id: string;
  fileName: string;
  fileType: string;
  sha256Hash: string;
  fileSizeBytes: number;
  uploadedAt: string;
  controlsCovered: string[];
}

export interface VaultControlItem {
  controlId: string;
  framework: string;
  title: string;
  status: "implemented" | "partial" | "planned" | "not_applicable";
  implementationNarrative: string;
  evidenceIds: string[];
}

export interface AuditorVaultData {
  documentId: string;
  documentTitle: string;
  framework: string;
  version: string;
  organizationName: string;
  generatedAt: string;
  contentMarkdown: string;
  signatures: CryptographicSignatureManifest[];
  evidence: VaultEvidenceItem[];
  controls: VaultControlItem[];
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function serializeSafeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export class AuditorVaultService {
  /**
   * Generates a self-contained, XSS-hardened HTML Auditor Review Package
   */
  generateStandaloneVaultHtml(data: AuditorVaultData): string {
    const controls = Array.isArray(data.controls) ? data.controls : [];
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    const signatures = Array.isArray(data.signatures) ? data.signatures : [];
    const normalizedData: AuditorVaultData = {
      ...data,
      controls,
      evidence,
      signatures,
    };

    const safeDataJson = serializeSafeJson(normalizedData);
    const scriptNonce = crypto.randomBytes(16).toString("base64");
    const generatedDateLabel = escapeHtml(
      Number.isNaN(Date.parse(data.generatedAt))
        ? data.generatedAt
        : new Date(data.generatedAt).toISOString()
    );

    const safeTitle = escapeHtml(data.documentTitle);
    const safeFramework = escapeHtml(data.framework);
    const safeVersion = escapeHtml(data.version);
    const safeOrgName = escapeHtml(data.organizationName);
    const safeContentMarkdown = escapeHtml(data.contentMarkdown);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none';" />
  <title>Auditor Review Package - ${safeTitle} (${safeFramework})</title>
  <style>
    :root {
      --bg: #090d16;
      --card-bg: #111827;
      --border: #1f2937;
      --text: #f3f4f6;
      --muted: #9ca3af;
      --primary: #3b82f6;
      --success: #10b981;
      --warning: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 24px;
    }
    .header {
      background: var(--card-bg);
      border: 1px solid var(--border);
      padding: 24px;
      border-radius: 8px;
      margin-bottom: 24px;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 600;
      background: #1e3a8a;
      color: #93c5fd;
      margin-right: 8px;
    }
    .badge-success { background: #064e3b; color: #a7f3d0; }
    .badge-warning { background: #78350f; color: #fde68a; }
    .nav-tabs {
      display: flex;
      gap: 12px;
      margin-bottom: 20px;
    }
    .nav-btn {
      background: var(--card-bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px 18px;
      border-radius: 6px;
      cursor: pointer;
      font-weight: 500;
    }
    .nav-btn.active {
      background: var(--primary);
      border-color: var(--primary);
      color: white;
    }
    .export-btn {
      background: var(--success);
      border-color: var(--success);
      color: white;
    }
    .tab-content { display: none; }
    .tab-content.active { display: block; }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 20px;
      margin-bottom: 16px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 12px;
    }
    th, td {
      border: 1px solid var(--border);
      padding: 10px 14px;
      text-align: left;
      vertical-align: top;
    }
    th { background: #1e293b; color: #cbd5e1; }
    pre {
      background: #020617;
      padding: 16px;
      border-radius: 6px;
      overflow-x: auto;
      font-family: monospace;
      font-size: 13px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .hash-chip {
      font-family: monospace;
      font-size: 11px;
      color: #38bdf8;
      background: #082f49;
      padding: 2px 6px;
      border-radius: 4px;
      display: inline-block;
      margin: 2px 4px 2px 0;
    }
    .finding-select {
      background: #1e293b;
      color: white;
      padding: 6px;
      border-radius: 4px;
      border: 1px solid var(--border);
    }
  </style>
</head>
<body>
  <div class="header">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <div>
        <span class="badge">${safeFramework}</span>
        <span class="badge">Self-Contained Auditor Review Package</span>
        <span class="badge">v${safeVersion}</span>
        <h1 style="margin-top: 8px;">${safeTitle}</h1>
        <p style="color: var(--muted); font-size: 14px; margin-top: 4px;">
          Organization: ${safeOrgName} | Generated: ${generatedDateLabel}
        </p>
      </div>
      <div>
        <button id="export-findings-btn" type="button" class="nav-btn export-btn">Export Audit Report</button>
      </div>
    </div>
  </div>

  <div class="nav-tabs" role="tablist">
    <button type="button" class="nav-btn active" data-tab="document">Document Content</button>
    <button type="button" class="nav-btn" data-tab="controls">Controls Matrix (${controls.length})</button>
    <button type="button" class="nav-btn" data-tab="evidence">Evidence Registry (${evidence.length})</button>
    <button type="button" class="nav-btn" data-tab="signatures">Signature Records (${signatures.length})</button>
  </div>

  <div id="tab-document" class="tab-content active">
    <div class="card">
      <h2 style="margin-bottom: 12px;">System Security Plan &amp; Policy Text</h2>
      <pre>${safeContentMarkdown}</pre>
    </div>
  </div>

  <div id="tab-controls" class="tab-content">
    <div class="card">
      <h2>Control Implementation Review Matrix</h2>
      <table>
        <thead>
          <tr>
            <th>Control ID</th>
            <th>Title</th>
            <th>Status</th>
            <th>Implementation Details</th>
            <th>Evidence Linked</th>
            <th>Auditor Finding</th>
          </tr>
        </thead>
        <tbody id="controls-table-body">
        </tbody>
      </table>
    </div>
  </div>

  <div id="tab-evidence" class="tab-content">
    <div class="card">
      <h2>Evidence Provenance Registry</h2>
      <table>
        <thead>
          <tr>
            <th>Evidence Name</th>
            <th>Type</th>
            <th>SHA-256 Provenance Hash</th>
            <th>Size</th>
            <th>Controls Satisfied</th>
          </tr>
        </thead>
        <tbody id="evidence-table-body">
        </tbody>
      </table>
    </div>
  </div>

  <div id="tab-signatures" class="tab-content">
    <div class="card">
      <h2>Executive Cryptographic Sign-Off Records</h2>
      <table>
        <thead>
          <tr>
            <th>Signature ID</th>
            <th>Signer</th>
            <th>Role</th>
            <th>Algorithm</th>
            <th>Signed At</th>
            <th>Verification</th>
          </tr>
        </thead>
        <tbody id="signatures-table-body">
        </tbody>
      </table>
    </div>
  </div>

  <script id="vault-data" type="application/json">${safeDataJson}</script>

  <script nonce="${scriptNonce}">
    (function () {
      "use strict";

      const data = JSON.parse(document.getElementById("vault-data").textContent || "{}");
      const auditorFindings = Object.create(null);

      function switchTab(tabId, activeButton) {
        document.querySelectorAll(".tab-content").forEach(function (el) {
          el.classList.remove("active");
        });
        document.querySelectorAll(".nav-tabs .nav-btn").forEach(function (el) {
          el.classList.remove("active");
        });
        const targetPanel = document.getElementById("tab-" + tabId);
        if (targetPanel) {
          targetPanel.classList.add("active");
        }
        if (activeButton) {
          activeButton.classList.add("active");
        }
      }

      document.querySelectorAll(".nav-tabs .nav-btn[data-tab]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          switchTab(btn.getAttribute("data-tab"), btn);
        });
      });

      function createTextCell(text, styles) {
        const td = document.createElement("td");
        td.textContent = String(text == null ? "" : text);
        if (styles) {
          Object.assign(td.style, styles);
        }
        return td;
      }

      function createSpan(className, text) {
        const span = document.createElement("span");
        span.className = className;
        span.textContent = String(text == null ? "" : text);
        return span;
      }

      // Populate Controls Matrix safely via DOM APIs
      const controlsTbody = document.getElementById("controls-table-body");
      (Array.isArray(data.controls) ? data.controls : []).forEach(function (c) {
        const tr = document.createElement("tr");

        tr.appendChild(createTextCell(c.controlId, { fontWeight: "600" }));
        tr.appendChild(createTextCell(c.title));

        const statusTd = document.createElement("td");
        statusTd.appendChild(createSpan("badge", c.status));
        tr.appendChild(statusTd);

        tr.appendChild(createTextCell(c.implementationNarrative, { fontSize: "13px", maxWidth: "320px" }));

        const evidenceTd = document.createElement("td");
        (Array.isArray(c.evidenceIds) ? c.evidenceIds : []).forEach(function (id) {
          evidenceTd.appendChild(createSpan("hash-chip", id));
        });
        tr.appendChild(evidenceTd);

        const findingTd = document.createElement("td");
        const select = document.createElement("select");
        select.className = "finding-select";
        const options = [
          ["untested", "Select Status"],
          ["effective", "Tested - Effective"],
          ["deficiency", "Deficiency Noted"],
          ["inconclusive", "Requires Evidence"]
        ];
        options.forEach(function (pair) {
          const opt = document.createElement("option");
          opt.value = pair[0];
          opt.textContent = pair[1];
          select.appendChild(opt);
        });
        select.addEventListener("change", function () {
          auditorFindings[String(c.controlId)] = {
            status: select.value,
            timestamp: new Date().toISOString()
          };
        });
        findingTd.appendChild(select);
        tr.appendChild(findingTd);

        controlsTbody.appendChild(tr);
      });

      // Populate Evidence Registry safely via DOM APIs
      const evidenceTbody = document.getElementById("evidence-table-body");
      (Array.isArray(data.evidence) ? data.evidence : []).forEach(function (e) {
        const tr = document.createElement("tr");
        tr.appendChild(createTextCell(e.fileName, { fontWeight: "600" }));
        tr.appendChild(createTextCell(String(e.fileType || "").toUpperCase()));

        const hashTd = document.createElement("td");
        const hashStr = String(e.sha256Hash || "");
        hashTd.appendChild(createSpan("hash-chip", hashStr ? hashStr.substring(0, 16) + "..." : "N/A"));
        tr.appendChild(hashTd);

        const sizeKb = ((Number(e.fileSizeBytes) || 0) / 1024).toFixed(1) + " KB";
        tr.appendChild(createTextCell(sizeKb));
        tr.appendChild(createTextCell((Array.isArray(e.controlsCovered) ? e.controlsCovered : []).join(", ")));

        evidenceTbody.appendChild(tr);
      });

      // Populate Signatures safely via DOM APIs — reflect actual verified boolean
      const sigTbody = document.getElementById("signatures-table-body");
      (Array.isArray(data.signatures) ? data.signatures : []).forEach(function (s) {
        const tr = document.createElement("tr");

        const sigIdTd = document.createElement("td");
        sigIdTd.appendChild(createSpan("hash-chip", s.signatureId));
        tr.appendChild(sigIdTd);

        tr.appendChild(createTextCell(s.signer && s.signer.email ? s.signer.email : ""));
        tr.appendChild(createTextCell(s.signer && s.signer.role ? s.signer.role : ""));
        tr.appendChild(createTextCell(s.algorithm));

        const signedDate = s.signedAt ? new Date(s.signedAt).toISOString() : "";
        tr.appendChild(createTextCell(signedDate));

        const verifyTd = document.createElement("td");
        const isVerified = s.verified === true;
        verifyTd.appendChild(
          createSpan(
            isVerified ? "badge badge-success" : "badge badge-warning",
            isVerified ? "Cryptographically Verified" : "Unverified"
          )
        );
        tr.appendChild(verifyTd);

        sigTbody.appendChild(tr);
      });

      const exportBtn = document.getElementById("export-findings-btn");
      if (exportBtn) {
        exportBtn.addEventListener("click", function () {
          const exportPayload = {
            documentId: data.documentId,
            documentTitle: data.documentTitle,
            framework: data.framework,
            auditedAt: new Date().toISOString(),
            findings: auditorFindings
          };
          const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          const safeFrameworkName = String(data.framework || "audit").replace(/[^a-zA-Z0-9_-]/g, "_");
          const safeDocId = String(data.documentId || "doc").replace(/[^a-zA-Z0-9_-]/g, "_");
          a.href = url;
          a.download = "audit-findings-" + safeFrameworkName + "-" + safeDocId + ".json";
          a.click();
          URL.revokeObjectURL(url);
        });
      }
    })();
  </script>
</body>
</html>`;
  }
}

export const auditorVaultService = new AuditorVaultService();
