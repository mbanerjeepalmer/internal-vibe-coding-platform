import type { GitHubChange } from './github-commit.ts';
/** Bind approval to target, branch heads and the exact bytes and modes. */
export async function gitHubReviewHash(repository:string,branch:string,baseCommit:string,remoteHead:string,changes:GitHubChange[]):Promise<string> {
 const raw=new TextEncoder().encode(JSON.stringify({repository,branch,baseCommit,remoteHead,changes}));
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',raw)),byte=>byte.toString(16).padStart(2,'0')).join('');
}
