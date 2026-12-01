import {execFileSync} from 'node:child_process';
import {readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';

// App Review scans every file for text, comments included. These come from
// bundled third-party Python code and are never used by Docuflex:
// - links to hosts in U.S.-embargoed countries (Guideline 5: a networkx
//   literature reference and a comment in spaCy's tests);
// - the itms-services URL scheme in urllib's list of known schemes
//   (Guideline 2.5.2), which Apple reads as installing apps.
const embargoedLink=/https?:\/\/(?:[A-Za-z0-9-]+\.)+(?:ir|sy|kp|cu)(?=[/:"'\s)<>]|$)[^\s"'<>)]*/g;
const forbidden=[
 {name:'link to an embargoed-country host',grep:String.raw`https?://([A-Za-z0-9-]+\.)+(ir|sy|kp|cu)([/:"' )<>]|$)`},
 {name:'itms-services URL scheme',grep:'itms-services'}
];

function clean(text){
 return text
  .replace(embargoedLink,'(link removed)')
  .replace(/,\s*'itms-services'/g,'')
  .replace(/'itms-services',\s*/g,'');
}

/** Remove the strings from Store resources; drop stale bytecode for edited modules. */
export async function scrubStoreText(resources){
 // Test suites are never run in the app, and spaCy's carry one of the links.
 await rm(join(resources,'runtime/python/lib/python3.12/site-packages/spacy/tests'),{recursive:true,force:true});
 const edited=[];
 for(const file of findForbidden(resources)){
  if(!file.endsWith('.py'))continue;
  const before=await readFile(file,'utf8');
  const after=clean(before);
  if(after===before)continue;
  await writeFile(file,after);
  edited.push(file);
  const cache=join(dirname(file),'__pycache__');
  const stem=basename(file,'.py')+'.';
  try{for(const entry of await readdir(cache))if(entry.startsWith(stem)&&entry.endsWith('.pyc'))await rm(join(cache,entry),{force:true});}catch{}
 }
 // Bytecode of other modules may hold the same strings in docstrings.
 for(const file of findForbidden(resources))if(file.endsWith('.pyc'))await rm(file,{force:true});
 return edited;
}

/** Files under resources that still contain a string App Review rejects. */
export function findForbidden(resources){
 const files=new Set();
 for(const {grep} of forbidden){
  try{
   const out=execFileSync('grep',['-rlaE','--exclude=*.zip',grep,resources],{encoding:'utf8',maxBuffer:64<<20});
   for(const line of out.split('\n'))if(line)files.add(line);
  }catch(error){if(error.status!==1)throw error;}
 }
 return [...files].sort();
}

export const forbiddenDescriptions=forbidden.map(entry=>entry.name);
