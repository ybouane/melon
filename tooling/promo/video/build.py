import subprocess, json
def dur(f): return float(subprocess.check_output(["ffprobe","-v","error","-show_entries","format=duration","-of","csv=p=0",f]))
vo=[f"vof/{i:02d}.wav" for i in range(1,10)]
D=[dur(f) for f in vo]
LEAD, GAP, XF, FPS = 0.45, 0.28, 0.35, 30
S=[]; t=LEAD
for d in D: S.append(t); t+=d+GAP
END = S[-1]+D[-1]+1.9
# scenes: (name, start, end)
names=["intro","spaces","tools","agents","servers","sync","custom",None,"outro"]
sc=[]
for i,n in enumerate(names):
    a = 0 if i==0 else S[i]-0.25
    b = (S[i+1]-0.25) if i+1<len(S) else END
    if n is None:
        m=(a+b)/2; sc.append(("open",a,m,XF)); sc.append(("private",m,b,XF))
    elif n=="spaces":
        v=S[i]; sc.append(("trip",a,v+0.6,0.12)); sc.append(("shop",v+0.6,v+1.55,0.12)); sc.append(("startup",v+1.55,v+2.65,0.2)); sc.append(("spaces",v+2.65,b,XF))
    else: sc.append((n,a,b,XF))
clips=[]
for k,(n,a,b,xf) in enumerate(sc):
    d=(b-a)+(xf if k<len(sc)-1 else 0)
    fr=int(round(d*FPS)); out=f"clips/{k:02d}-{n}.mp4"
    title = n in ("intro","outro")
    z = "1+0.045*on/%d"%fr if not title else "1.02+0.03*on/%d"%fr
    vf=(f"[0]zoompan=z='{z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={fr}:s=1920x1080:fps={FPS},format=yuv420p[bg];"+
        (f"[1]format=rgba,fade=t=in:st=0:d=0.1:alpha=1[fg];" if d<1.3 else f"[1]format=rgba,fade=t=in:st=0.15:d=0.45:alpha=1[fg];")+
        (f"[bg][fg]overlay=x=0:y=0,trim=duration={d:.3f}[v]" if d<1.3 else f"[bg][fg]overlay=x=0:y='if(lt(t,0.6),22*(1-t/0.6),0)':shortest=0,trim=duration={d:.3f}[v]"))
    subprocess.run(["ffmpeg","-v","error","-y","-loop","1","-framerate",str(FPS),"-i",f"layers/{n}-bg.png","-loop","1","-framerate",str(FPS),"-i",f"layers/{n}-fg.png",
        "-filter_complex",vf,"-map","[v]","-t",f"{d:.3f}","-c:v","libx264","-preset","medium","-crf","16","-pix_fmt","yuv420p",out],check=True)
    clips.append((out,d,xf))
# xfade chain
inputs=[]; [inputs.extend(["-i",c]) for c,_,_ in clips]
fc=""; prev="[0:v]"; off=0
for k in range(1,len(clips)):
    xf=clips[k-1][2]; off += clips[k-1][1]-xf
    fc+=f"{prev}[{k}:v]xfade=transition=fade:duration={xf}:offset={off:.3f}[x{k}];"; prev=f"[x{k}]"
subprocess.run(["ffmpeg","-v","error","-y",*inputs,"-filter_complex",fc.rstrip(";"),"-map",prev,"-c:v","libx264","-crf","16","-preset","medium","-pix_fmt","yuv420p","video_silent.mp4"],check=True)
# audio: voice lines at S_i, music ducked under voice
ain=[]; parts=[]
for i,f in enumerate(vo):
    ain+=["-i",f]; ms=int(S[i]*1000); parts.append(f"[{i}:a]aresample=44100,adelay={ms}|{ms}[v{i}]")
mi=len(vo); ain+=["-i","music.wav"]
fc=";".join(parts)+";"+"".join(f"[v{i}]" for i in range(len(vo)))+f"amix=inputs={len(vo)}:normalize=0,volume=1.6,apad[voice];"
fc+=f"[voice]asplit[vo1][vo2];[{mi}:a]atrim=0:{END:.3f},afade=t=in:d=0.6,afade=t=out:st={END-1.6:.3f}:d=1.6,volume=0.55[mus];"
fc+="[mus][vo1]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=350[duck];[duck][vo2]amix=inputs=2:normalize=0,alimiter=limit=0.95,atrim=0:%.3f[a]"%END
subprocess.run(["ffmpeg","-v","error","-y",*ain,"-filter_complex",fc,"-map","[a]","-c:a","aac","-b:a","192k","audio.m4a"],check=True)
subprocess.run(["ffmpeg","-v","error","-y","-i","video_silent.mp4","-i","audio.m4a","-c:v","copy","-c:a","copy","-shortest","melon-demo.mp4"],check=True)
print(json.dumps({"starts":[round(s,2) for s in S],"end":round(END,2),"scenes":[(n,round(a,2),round(b,2)) for n,a,b,_ in sc]}))
