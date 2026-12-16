#!/usr/bin/env node
/** Inspect a Windows installer without running it: 7-Zip archive listing + isolated extraction.
 *
 * The installer template must keep a compressor whose solid stream carries its own signature (bzip2 here).
 * 7-Zip tells a solid from a non-solid NSIS archive by byte 3 of the stream at the data offset. For solid zlib
 * that byte is the tail of the first deflate block's Huffman table, and a header whose first block leaves no
 * unused code emits 0x80 there; 7-Zip then reads the archive as "non-solid deflate" and rejects a valid
 * installer. The Tauri template only emits solid streams, so the compressor is a format choice, not a
 * 7-Zip defect to fall back around.
 *
 * Solid bzip2 starts with a real block header (0x31, then the 24-bit origPtr of the first block), so the
 * format is read, not guessed. One hole remains in the same 7-Zip test: about one build in 256 has an origPtr
 * ending in 0x80, which again trips the "non-solid" branch. That is checked below before 7-Zip runs, so the
 * failure names its cause instead of looking like a broken installer; a rebuild produces a different origPtr. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workDir } from './work-dir.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');

function main(){
const [installerArg,extractArg,sevenZipArg]=process.argv.slice(2);
if(!installerArg||!extractArg||!sevenZipArg)throw Error('Usage: verify-installer-licenses.mjs <installer> <new-extract-directory> <7z-executable>');
const installer=path.resolve(installerArg),extract=path.resolve(extractArg),sevenZip=/[\\/]/.test(sevenZipArg)?path.resolve(sevenZipArg):sevenZipArg;
// 解包目录必须是一个尚不存在的、位于本地工作目录（见 work-dir.mjs）之内的路径：不往源码树或系统目录里落解包产物
if(!extract.startsWith(workDir()+path.sep)||fs.existsSync(extract))throw Error('Use a new, not yet existing extraction directory inside the local work directory (ZIEDIT_WORK_DIR)');
const run=args=>{const r=spawnSync(sevenZip,args,{encoding:'utf8',maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe']});if(r.status!==0)throw Error(r.stderr||r.stdout);return r.stdout;};
// The solid stream starts right after the 28-byte NSIS first header (DEADBEEF + "NullsoftInst", found at a 512-byte boundary).
const installerBytes=fs.readFileSync(installer),signature=Buffer.from('efbeadde4e756c6c736f6674496e7374','hex');
let firstHeader=-1;
for(let at=installerBytes.indexOf(signature);at>=0;at=installerBytes.indexOf(signature,at+1))if((at-4)%512===0){firstHeader=at;break;}
const stream=firstHeader<0?[]:installerBytes.subarray(firstHeader+24,firstHeader+28);
if(stream[0]!==0x31||stream[1]>13)throw Error('Installer data stream is not the reviewed solid-bzip2 layout (expected the NSIS bzip2 block header 0x31 followed by a 24-bit origPtr below 900000)');
if(stream[3]===0x80)throw Error('7-Zip heuristic collision: byte 3 of the solid-bzip2 stream is 0x80 (the first block origPtr ends in 0x80, about one build in 256), so 7-Zip would read this valid installer as non-solid deflate. The installer format is correct; build it again for a different origPtr.');
const listing=run(['l','-slt',installer]);
if(!/Type = Nsis/.test(listing)||!/Method = BZip2/.test(listing)||/Method = (?:LZMA|Deflate)/i.test(listing))throw Error('Installer uses unreviewed format/compressor');
const entries=listing.split(/\r?\n\r?\n/).filter(block=>/^Path = /m.test(block)).map(block=>({path:/^Path = (.*)$/m.exec(block)?.[1].trim(),size:Number(/^Size = (\d+)$/m.exec(block)?.[1]??-1)})).filter(x=>x.size>=0);
if(entries.some(e=>path.isAbsolute(e.path)||e.path.split(/[\\/]/).includes('..')))throw Error('Unsafe installer member');
fs.mkdirSync(extract,{recursive:true});run(['x',installer,'-o'+extract,'-y']);
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);
const expected=new Set(['ziedit.exe','LICENSE','THIRD-PARTY-NOTICES.md','unicode-emojis.NOTICE.md','uninstall.exe']);let compared=0;
function same(source,target){if(!fs.existsSync(target)||!fs.readFileSync(source).equals(fs.readFileSync(target)))throw Error('Installer payload missing/changed '+target);compared++;}
const targetDir=path.resolve(path.dirname(installer),'../..');
const builtExe=fs.readFileSync(path.join(targetDir,'ziedit.exe'));
const packagedExe=fs.readFileSync(path.join(extract,'ziedit.exe'));
const marker=Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'),replacement=Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS');
const patched=Buffer.from(builtExe),markerOffset=patched.indexOf(marker);
let bundleTypePatch=false;
if(!builtExe.equals(packagedExe)&&markerOffset>=0&&patched.indexOf(marker,markerOffset+1)<0){replacement.copy(patched,markerOffset);bundleTypePatch=patched.equals(packagedExe);}
if(!builtExe.equals(packagedExe)&&!bundleTypePatch)throw Error('Packaged executable differs beyond the exact Tauri UNK-to-NSS bundle type marker');
for(const [source,destination]of [['LICENSE','LICENSE'],['THIRD-PARTY-NOTICES.md','THIRD-PARTY-NOTICES.md'],['src/markdown-view/unicode-emojis.NOTICE.md','unicode-emojis.NOTICE.md']])same(path.join(root,source),path.join(extract,destination));
for(const group of ['font-licenses','third-party-licenses'])for(const file of walk(path.join(root,'public',group))){const relative=path.relative(path.join(root,'public'),file).split(path.sep).join('/');expected.add(relative);same(file,path.join(extract,relative));}
// uninstall.exe（若 7z 物化出该条目）由 makensis 随每次构建生成，哈希随构建变化：
// 按名放行 + PE 魔数/尺寸校验 + 哈希入报告留档；是否物化取决于 7z 对卸载段的解析，不作为要求。
const uninstallerPath=path.join(extract,'uninstall.exe');let uninstaller=null;
if(fs.existsSync(uninstallerPath)){const uninstallerBytes=fs.readFileSync(uninstallerPath);
if(uninstallerBytes.subarray(0,2).toString('ascii')!=='MZ'||uninstallerBytes.length<64*1024||uninstallerBytes.length>8*1024*1024)throw Error('Uninstaller payload is not a plausible makensis-generated PE');
uninstaller={bytes:uninstallerBytes.length,sha256:sha(uninstallerBytes)};}
const nsis=JSON.parse(fs.readFileSync(path.join(root,'compliance/third-party-sources/windows-installer/manifest.json'),'utf8'));
const def=JSON.parse(fs.readFileSync(path.join(root,'compliance/third-party-sources/windows-installer/default-nsis-3.11/manifest.json'),'utf8'));
const toolsets=[nsis.tools,def.tools];const plugins=[];
for(const file of walk(path.join(extract,'$PLUGINSDIR'))){const name=path.basename(file),bytes=fs.readFileSync(file),digest=sha(bytes);const reviewed=toolsets.flat().some(item=>item.sha256===digest&&item.bytes===bytes.length);if(!reviewed)throw Error('Unreviewed installer plugin/artwork '+name);plugins.push({path:name,bytes:bytes.length,sha256:digest});}
for(const file of walk(extract)){const relative=path.relative(extract,file).split(path.sep).join('/');if(!relative.startsWith('$PLUGINSDIR/')&&!expected.has(relative))throw Error('Unexpected installer payload '+relative);}
const report={schemaVersion:1,platform:process.platform,installerPath:path.relative(root,installer).split(path.sep).join('/'),installerSHA256:sha(fs.readFileSync(installer)),installerBytes:fs.statSync(installer).size,method:'NSIS archive listing and isolated extraction with 7-Zip; no installer execution. Every readable legal/source payload compared to audited source, runtime EXE compared to build output, installer plugins/artwork matched audited NSIS hashes; unknown members rejected.',compressor:'BZip2',exeComparison:{builtSHA256:sha(builtExe),packagedSHA256:sha(packagedExe),exactTauriBundleTypePatch:bundleTypePatch,markerOffset:bundleTypePatch?markerOffset:null},comparedFiles:compared,uninstaller,plugins,legalDirectories:['font-licenses','third-party-licenses'],sourceOffer:'third-party-licenses/SOURCE-OFFERS.txt points to the public repository (compliance/) for corresponding sources',webviewBootstrapperBundled:false,vcRuntimeBundled:false,status:'passed',limitations:'Validates this Windows x64 package only; does not run installer or certify macOS/Linux/AppImage contents.'};
fs.writeFileSync(path.join(extract,'verification-report.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}

/** Is this module the command-line entry? Shared implementation and rationale: scripts/invoked-directly.mjs. */
import { invokedDirectly } from './invoked-directly.mjs';
export { invokedDirectly };

if(invokedDirectly(process.argv[1], import.meta.url))main();
