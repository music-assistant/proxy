# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please report it responsibly.

**Do not open a public GitHub issue for security vulnerabilities.**

Instead, please email security@openhomefoundation.org with:

- A description of the vulnerability
- Steps to reproduce the issue
- Any potential impact

We will acknowledge receipt within 48 hours and provide an estimated timeline for a fix.

## Scope

This repository contains a shared caching reverse proxy that fronts public music-metadata APIs for the Music Assistant fleet. Security concerns may include:

- Ways to make the proxy fetch from hosts outside the provider allowlist (SSRF / open proxy)
- Leakage of the injected shared app-level API keys (in responses, logs, or cached data)
- Cache poisoning — causing the shared cache to serve the wrong bytes for a request
- Denial of service against the shared proxy or its cache store

The proxy injects six shared **app-level** keys (TheAudioDB, Fanart.tv, Apple Music, Last.fm, AcoustID and Qobuz) and holds eight more that it never sends anywhere. None of them is a user credential, and the proxy never handles per-user secrets. See "Secret Custody" in [docs/DESIGN.md](docs/DESIGN.md).

## Supported Versions

Only the latest version on the `main` branch is actively maintained.
