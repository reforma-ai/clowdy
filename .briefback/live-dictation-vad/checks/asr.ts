import path from 'node:path';
import { createVoiceDetector } from '../../../apps/desktop/src/main/speech/voiceDetector.ts';
import { transcribe } from '../../../apps/desktop/src/main/speech/speechWorker.ts';
import { LiveTranscript } from '../../../apps/desktop/src/renderer/features/chats/dictation/liveTranscript.ts';
const root=process.cwd();
const addon=root+'/apps/desktop/runtime/speech/darwin-arm64/sherpa-onnx.node';
const model=process.argv[2];
const setup={addon,encoder:path.join(model,'encoder.int8.onnx'),decoder:path.join(model,'decoder.int8.onnx'),joiner:path.join(model,'joiner.int8.onnx'),tokens:path.join(model,'tokens.txt'),threads:4};
const wav=new DataView(await Bun.file(process.argv[3]).arrayBuffer());let offset=12;while(String.fromCharCode(...new Uint8Array(wav.buffer,offset,4))!=='data')offset+=8+wav.getUint32(offset+4,true);
const speech=Float32Array.from(new Int16Array(wav.buffer,offset+8,wav.getUint32(offset+4,true)/2),v=>v/32768);
const gap=Float32Array.from({length:16000*8},(_,i)=>.08*(Math.sin(i*2*Math.PI*220/16000)+.5*Math.sin(i*2*Math.PI*330/16000)+.3*Math.sin(i*2*Math.PI*440/16000))*(.6+.4*Math.sin(i*Math.PI*2/8000)));
for(const scenario of ['silence','instrumental','speech-over-music']){
const audio=new Float32Array(speech.length*2+gap.length+16000*2);audio.set(speech);if(scenario!=='silence')audio.set(gap,speech.length);audio.set(speech,speech.length+gap.length);if(scenario==='speech-over-music')for(let i=0;i<audio.length;i++)audio[i]+=.035*Math.sin(i*2*Math.PI*220/16000);
for(const mode of ['prior','silero']){
const detect=createVoiceDetector(addon,root+'/apps/desktop/src/main/speech/vad/silero_vad.onnx');const live=new LiveTranscript(mode==='silero');let scanned=0,count=0,total=0,decodeMs=0;const results=[];
for(let end=8192;end<=audio.length;end+=8192){const heard=audio.subarray(0,end);if(mode==='silero'){const to=Math.floor(end/512)*512;live.observe(scanned,detect(audio.subarray(scanned,to)));scanned=to;}const req=live.next(heard);if(!req)continue;count++;total+=(req.to-req.from)/16000;const at=performance.now();const text=transcribe({type:'transcribe',id:'check',samples:audio.slice(req.from,req.to),sampleRate:16000,setup});decodeMs+=performance.now()-at;live.accept(req,text);results.push({at:end/16000,from:req.from/16000,to:req.to/16000,freeze:req.freeze,text});}
console.log(JSON.stringify({scenario,mode,count,total,decodeMs,text:live.text,results}));}}
