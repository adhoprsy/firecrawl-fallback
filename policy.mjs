#!/usr/bin/env node
// Which sites may escalate from the local Firecrawl service to the paid official API.
// Read by proxy.mjs on every request, so edits take effect without a restart.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FILE = new URL('./policy.json', import.meta.url);

export function loadPolicy() {
  try {
    const p = JSON.parse(readFileSync(FILE, 'utf8'));
    return {
      cloudDefault: p.cloudDefault === 'allow' ? 'allow' : 'deny',
      cloudAllow: Array.isArray(p.cloudAllow) ? p.cloudAllow.map(String) : [],
    };
  } catch (e) {
    // A broken or missing policy file must never open the paid route.
    return { cloudDefault: 'deny', cloudAllow: [], error: e.message };
  }
}

// "example.com" matches the host and its subdomains; "*.example.com" matches subdomains only.
export function cloudAllowed(policy, targetUrl) {
  if (policy.cloudDefault === 'allow') return true;
  let host;
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return policy.cloudAllow.some(entry => {
    const raw = entry.toLowerCase();
    if (raw.startsWith('*.')) return host.endsWith(`.${raw.slice(2)}`);
    return host === raw || host.endsWith(`.${raw}`);
  });
}

function save(policy) {
  writeFileSync(FILE, `${JSON.stringify(policy, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, arg] = process.argv.slice(2);
  const policy = loadPolicy();
  if (cmd === 'allow' && arg) {
    if (!policy.cloudAllow.includes(arg)) policy.cloudAllow.push(arg);
    save(policy);
  } else if (cmd === 'deny' && arg) {
    policy.cloudAllow = policy.cloudAllow.filter(e => e !== arg);
    save(policy);
  } else if (cmd === 'default' && (arg === 'allow' || arg === 'deny')) {
    policy.cloudDefault = arg;
    save(policy);
  } else if (cmd !== 'list') {
    console.log('usage: node policy.mjs list | allow <host> | deny <host> | default <allow|deny>');
    process.exit(1);
  }
  console.log(JSON.stringify(loadPolicy(), null, 2));
}
