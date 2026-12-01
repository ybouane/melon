import json, subprocess
tl=json.load(open("tl.json")); S=tl["S"]; END=tl["END"]
ins=[]; parts=[]; n=0
def add(f, at, vol, name):
    global n
    ins.extend(["-i", f]); ms=int(max(0,at)*1000)
    parts.append(f"[{n}:a]aresample=48000,aformat=channel_layouts=stereo,volume={vol},adelay={ms}|{ms}[{name}]"); n+=1
for i in range(9): add(f"vof/{i+1:02d}.wav", S[i], 1.0, f"v{i}")
sfx=[("sfx-whoosh.mp3",S[1]+.05,.55),("sfx-whoosh.mp3",S[2]-.25,.6),("sfx-pop.mp3",S[3]+.53,.35),("sfx-pop.mp3",S[3]+1.16,.35),("sfx-pop.mp3",S[3]+1.94,.35),
     ("sfx-pop.mp3",S[3]+3.3,.45),("sfx-pop.mp3",S[6]+1.05,.35),("sfx-whoosh.mp3",S[6]+2.45,.5),("sfx-whoosh.mp3",S[7]-.1,.4),("sfx-rise.mp3",S[8]-.2,.55)]
for k,(f,at,v) in enumerate(sfx): add(f, at, v, f"s{k}")
add("music.wav", 0, 1.0, "m")
fc=";".join(parts)
fc+=";"+"".join(f"[v{i}]" for i in range(9))+"amix=inputs=9:normalize=0,volume=1.5,apad[vox];[vox]asplit[vx1][vx2]"
fc+=";"+"".join(f"[s{k}]" for k in range(len(sfx)))+f"amix=inputs={len(sfx)}:normalize=0[sfx]"
fc+=f";[m]atrim=0:{END:.3f},afade=t=in:d=0.4,afade=t=out:st={END-1.8:.3f}:d=1.8,volume=0.3[mus]"
fc+=";[mus][vx1]sidechaincompress=threshold=0.04:ratio=5:attack=20:release=300[duck]"
fc+=f";[duck][sfx][vx2]amix=inputs=3:normalize=0,atrim=0:{END:.3f},loudnorm=I=-14:TP=-1:LRA=11[a]"
subprocess.run(["ffmpeg","-v","error","-y",*ins,"-filter_complex",fc,"-map","[a]","-ar","48000","-c:a","aac","-b:a","256k","audio.m4a"],check=True)
print("audio ok", END)
