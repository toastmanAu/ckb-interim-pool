/**
 * config.js — deployment-specific values for the public site.
 *
 * LAUNCH_STATE gates whether stratum endpoints are presented as an open
 * invitation. While 'beta', the site can be live before regional servers
 * exist without implying the pool is accepting public miners.
 */

export const API_BASE = 'https://api.wyltekpool.com';

/** 'beta' = testers only. 'public' = open for mining. */
export const LAUNCH_STATE = 'beta';

/** Set during Task 13. Required before the site goes public. */
export const SUPPORT_URL = '';

export const ENDPOINTS = [
  { region: 'Australia',   host: 'au.wyltekpool.com',    port: 3333 },
  { region: 'Europe',      host: 'eu.wyltekpool.com',    port: 3333 },
  { region: 'US',          host: 'us.wyltekpool.com',    port: 3333 },
  { region: 'Asia',        host: 'asia.wyltekpool.com',  port: 3333 },
];
