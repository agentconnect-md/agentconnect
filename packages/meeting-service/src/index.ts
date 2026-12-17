#!/usr/bin/env node
// The `agentconnect-meeting-service` entry point.
import { runCli } from './cli.js'

await runCli(process.argv.slice(2))
