<script lang="ts">
 let { appId }: { appId: string } = $props();
 let selected = $state<File | undefined>();
 let status = $state('');
 let busy = $state(false);
 async function upload() {
  if (!selected || busy) return;
  if (selected.size > 1_100_000) { status='Artifact exceeds the 1.1 MB limit.'; return; }
  busy=true; status='';
  try {
   const contents=await selected.text();
   JSON.parse(contents);
   const response=await fetch(`/api/kitchen/${encodeURIComponent(appId)}/prototype-deploy`,{method:'POST',headers:{'Content-Type':'application/json'},body:contents});
   const result=await response.json() as {success?:boolean;message?:string;workerName?:string};
   status=result.success ? `Uploaded ${result.workerName}. The endpoint does not configure a public URL or apply migrations.` : (result.message ?? 'Prototype upload failed.');
  } catch { status='Could not read or upload the JSON artifact.'; }
  finally { busy=false; }
 }
</script>
<div class="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-slate-800">
 <p class="font-semibold">Experimental prototype upload</p>
 <p>Uploads prebuilt code to the separate prototype account and replaces this app’s prototype Worker. It does not deploy the normal app. Only use non-production data.</p>
 <label class="block">Prebuilt artifact JSON <input type="file" accept="application/json,.json" onchange={(e) => { selected=e.currentTarget.files?.[0]; status=''; }} class="mt-1 block w-full" /></label>
 <button type="button" onclick={upload} disabled={!selected || busy} class="w-full rounded bg-amber-700 px-2 py-1.5 font-medium text-white disabled:opacity-50">{busy ? 'Uploading…' : 'Upload prototype'}</button>
 {#if status}<p role="status" class="break-words">{status}</p>{/if}
</div>
