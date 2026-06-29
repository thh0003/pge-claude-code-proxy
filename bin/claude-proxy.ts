#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ProxyStack } from '../lib/proxy-stack';

const app = new cdk.App();

new ProxyStack(app, 'ClaudeCodeProxyStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description: 'Transparent Squid CONNECT forward proxy for Claude Code (single EC2 instance).',
});
