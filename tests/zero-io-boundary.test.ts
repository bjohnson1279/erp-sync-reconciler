import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DOMAIN_DIR = resolve(__dirname, '..', 'src', 'domain');

const ALLOWED_EXTERNAL_IMPORTS = new Set(['decimal.js', 'node:crypto']);

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];

  // Static import/export ... from '...'
  const fromRegex = /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(fromRegex)) {
    if (match[1]) {
      specifiers.push(match[1]);
    }
  }

  // Side-effect import '...'
  const sideEffectRegex = /^\s*import\s+['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(sideEffectRegex)) {
    if (match[1]) {
      specifiers.push(match[1]);
    }
  }

  // Dynamic import('...') and require('...')
  const dynamicRegex = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(dynamicRegex)) {
    if (match[1]) {
      specifiers.push(match[1]);
    }
  }

  return specifiers;
}

describe('Zero-I/O boundary enforcement for src/domain/', () => {
  const domainFiles = collectTsFiles(DOMAIN_DIR);

  it('finds domain source files to audit', () => {
    expect(domainFiles.length).toBeGreaterThanOrEqual(4);
  });

  it('10. asserts src/domain/ imports ONLY decimal.js, node:crypto, or ./ internal domain modules', () => {
    const violations: string[] = [];

    for (const filePath of domainFiles) {
      const content = readFileSync(filePath, 'utf8');
      const specifiers = extractImportSpecifiers(content);

      for (const specifier of specifiers) {
        const isAllowedExternal = ALLOWED_EXTERNAL_IMPORTS.has(specifier);
        const isInternalDomainModule = specifier.startsWith('./');

        if (!isAllowedExternal && !isInternalDomainModule) {
          violations.push(`${filePath}: disallowed import "${specifier}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('asserts src/domain/ contains no non-deterministic clock, randomness, env, or I/O globals', () => {
    const forbiddenPatterns: Array<{ name: string; regex: RegExp }> = [
      { name: 'Date.now', regex: /\bDate\.now\s*\(/ },
      { name: 'new Date()', regex: /\bnew\s+Date\s*\(\s*\)/ },
      { name: 'Math.random', regex: /\bMath\.random\s*\(/ },
      { name: 'process.env', regex: /\bprocess\.env\b/ },
      { name: 'fetch()', regex: /\bfetch\s*\(/ },
      { name: 'setTimeout', regex: /\bsetTimeout\s*\(/ },
      { name: 'setInterval', regex: /\bsetInterval\s*\(/ },
    ];

    const violations: string[] = [];

    for (const filePath of domainFiles) {
      const content = readFileSync(filePath, 'utf8');
      for (const { name, regex } of forbiddenPatterns) {
        if (regex.test(content)) {
          violations.push(`${filePath}: forbidden non-deterministic/I/O call "${name}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
