/** Read-only planning only. Does not execute SQL or establish a lock. */
export type Migration = {name:string; sql:string};
export type AppliedMigration = {name:string; sha256:string};
export type PlannedMigration = Migration & {sha256:string};

export async function planPrototypeMigrations(proposed: unknown, applied: unknown): Promise<PlannedMigration[]> {
 if (!Array.isArray(proposed) || proposed.length > 100 || !Array.isArray(applied) || applied.length > 100) throw new Error('Invalid migrations.');
 const all: PlannedMigration[] = [];
 let bytes = 0;
 let lastName = '';
 let lastNumber = '';
 for (const migration of proposed) {
  if (!migration || typeof migration !== 'object' || Array.isArray(migration)) throw new Error('Invalid migration.');
  const {name,sql}=migration as Partial<Migration>;
  if (typeof name !== 'string' || !/^\d{4}_[a-z0-9][a-z0-9_-]*\.sql$/.test(name) || name.length > 128 || typeof sql !== 'string' || !sql.trim()) throw new Error('Invalid migration.');
  if (lastName && (name <= lastName || name.slice(0,4) === lastNumber)) throw new Error('Migrations must have distinct, increasing numbers.');
  lastName=name; lastNumber=name.slice(0,4);
  const content=new TextEncoder().encode(sql); bytes += content.byteLength;
  if (content.byteLength > 100_000 || bytes > 750_000) throw new Error('Migrations exceed size limits.');
  const digest=await crypto.subtle.digest('SHA-256',content);
  const sha256=Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,'0')).join('');
  all.push({name,sql,sha256});
 }
 if (applied.length > all.length) throw new Error('Applied migration is missing.');
 for (let i=0;i<applied.length;i++) {
  const record=applied[i] as Partial<AppliedMigration> | null;
  if (!record || typeof record !== 'object' || record.name !== all[i].name || record.sha256 !== all[i].sha256) throw new Error('Applied migration history differs.');
 }
 return all.slice(applied.length);
}
