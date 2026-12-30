'use strict';
/**
 * An infinity pool at the end of the day, drawn on the phone. It shows what is
 * on: the light's color, jets, heat at the horizon and fire. Old values make it
 * gray and still. Without WebGL, the page is simply blue.
 */
const Water = (() => {
  const VERTEX = 'attribute vec2 a; void main() { gl_Position = vec4(a, 0, 1); }';
  // T time, uH height of the horizon, uD day, uJ jets, uF fire, uHe heat, uL light, uC its color, uO old.
  const FRAGMENT = `precision highp float;uniform vec2 R;uniform float T,uH,uD,uJ,uF,uHe,uL,uO;uniform vec3 uC;
float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*f*(f*(f*6.-15.)+10.);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}
float wave(vec2 p){float a=.5,s=0.;mat2 m=mat2(.8,.6,-.6,.8);for(int i=0;i<5;i++){s+=a*n(p+T*vec2(.22,.31)*(1.+float(i)*.35));p=m*p*1.93+7.;a*=.47;}return s;}
vec3 sky(vec2 d){float y=clamp(d.y,0.,1.);
 vec3 top=mix(vec3(.004,.020,.052),vec3(.009,.100,.285),uD),mid=mix(vec3(.010,.062,.150),vec3(.012,.105,.262),uD),low=mix(vec3(.040,.150,.280),vec3(.17,.36,.52),uD);
 vec3 c=mix(low,mid,1.-exp(-y*mix(9.,24.,uD)));c=mix(c,top,smoothstep(.10,.95,y));
 float g=exp(-y*mix(14.,24.,uD))*exp(-pow((d.x-.55)*1.5,2.));return c+uHe*g*mix(vec3(.75,.33,.06),vec3(.40,.22,.05),uD);}
void main(){vec2 q=gl_FragCoord.xy/R;float a=R.x/R.y,x=(q.x-.5)*a;vec3 c;
 float e=q.y-uH;
 if(e>0.)c=sky(vec2(x/a+.5,e/(1.-uH)));
 else{float d=.30/(-e+.004);vec2 p=vec2(x*d*1.35,d);float am=(.10+.34*uJ)*clamp(1.6/d,.0,1.);
  vec2 s=p*vec2(1.5,1.1)*(1.+.35*uJ);float k=.045;float w0=wave(s);vec2 g=vec2(wave(s+vec2(k,0))-w0,wave(s+vec2(0,k))-w0)/k;
  vec3 N=normalize(vec3(-g.x*am,1.,-g.y*am)),V=normalize(vec3(x*1.2,e*1.25-.02,1.));vec3 r=reflect(V,N);r.y=abs(r.y);
  float F=.03+.97*pow(1.-clamp(dot(-V,N),0.,1.),4.2);
  vec3 body=mix(vec3(.003,.024,.050),vec3(.006,.170,.330),uD);
  float glow=exp(-pow((x+.02)*1.5,2.)*1.2)*exp(-pow((e+uH*.60)*4.2/uH*.42,2.)*2.4);
  float li=pow(clamp(.5+g.x*.24+g.y*.34,0.,1.6),1.7);
  body+=uC*uL*(glow*1.05+.05)*(.35+1.1*li)*mix(1.,.55,uD);body+=vec3(.25,.5,.6)*uD*.12*li;
  c=mix(body,sky(vec2(x/a+.5+r.x*.45,r.y*1.05)),clamp(F,0.,1.));
  float fx=x-a*.30+g.x*.05*(1.+uJ);c+=uF*vec3(1.,.36,.06)*exp(-fx*fx*160./(a+.3))*(.35+.65*li)*(.85+.15*sin(T*5.+sin(T*3.1)*2.))*exp(e*2.2);
  c+=mix(vec3(.10,.22,.32),vec3(.25,.3,.32),uD)*exp(e*420.)*.5;}
 {vec2 f=vec2(x-a*.30,max(e,0.)*1.6);c+=uF*vec3(1.,.36,.07)*(.42*exp(-dot(f,f)*90.)+.5*exp(-dot(f,f)*1400.))*(.9+.1*sin(T*5.+sin(T*3.1)*2.))*step(0.,e);}
 c=mix(c,vec3(dot(c,vec3(.3,.5,.2)))*vec3(.80,.95,1.12)*.8,uO*.88);c=1.-exp(-c*1.55);c=pow(c,vec3(1./2.2));c+=(h(gl_FragCoord.xy+fract(T))-.5)/200.;gl_FragColor=vec4(c,1.);}`;
  const NAMES = ['uD', 'uJ', 'uF', 'uHe', 'uL', 'uO'];
  const FRAME_MS = 33;
  const STILL_MS = 500;
  /** Old values stand still, so there is nothing new to draw. */
  const isStill = () => isCalm.matches || (!!wanted.old && now.uO > 0.99);
  const canvas = document.getElementById('water');
  const gl = canvas.getContext('webgl', { antialias: false });
  const isDark = matchMedia('(prefers-color-scheme: dark)');
  const isCalm = matchMedia('(prefers-reduced-motion: reduce)');
  const at = {};
  const now = { uD: 0, uJ: 0, uF: 0, uHe: 0, uL: 0, uO: 0, color: [0.02, 0.42, 0.95] };
  let wanted = {};
  let clock = 20;
  let last = 0;
  let isFirst = true;

  /** A color wheel's hue (0-360) and saturation (0-100), as light in water. */
  function glow([hue, saturation]) {
    return [0, 8, 4].map((n) => {
      const k = (n + hue / 30) % 12;
      const pure = 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
      return 0.02 + 0.8 * (1 - (saturation / 100) * (1 - pure)) ** 2.2;
    });
  }

  function prepare() {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'a');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    for (const name of ['R', 'T', 'uH', 'uC', ...NAMES]) at[name] = gl.getUniformLocation(program, name);
    return true;
  }

  function draw(time) {
    if (gl.isContextLost()) return void (canvas.hidden = true);
    requestAnimationFrame(draw);
    if (time - last < (isStill() ? STILL_MS : FRAME_MS)) return;
    const seconds = Math.min(0.1, (time - last) / 1000);
    last = time;
    const share = isFirst || isCalm.matches ? 1 : 1 - Math.exp(-seconds * 2.2);
    isFirst = false;
    const goal = {
      uD: +!isDark.matches, uJ: +!!wanted.jets, uF: +!!wanted.fire, uHe: +!!wanted.heat, uL: +!!wanted.light, uO: +!!wanted.old,
    };
    for (const name of NAMES) now[name] += (goal[name] - now[name]) * share;
    if (!isCalm.matches) clock += seconds * (1 - now.uO);
    const color = wanted.isMoving ? glow([(clock * 12) % 360, 85]) : wanted.color ? glow(wanted.color) : [0.02, 0.42, 0.95];
    now.color = now.color.map((c, i) => c + (color[i] - c) * share);

    const box = canvas.getBoundingClientRect();
    const scale = Math.min(devicePixelRatio || 1, 1.5);
    const [width, height] = [Math.round(box.width * scale), Math.round(box.height * scale)];
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    // The horizon stays below the words.
    const words = document.querySelector('#pair:not([hidden]) > :last-child, #words:not([hidden]) > :last-child')?.getBoundingClientRect();
    const gap = box.width > 800 ? box.height * 0.09 : 56;
    const horizon = words ? 1 - (words.bottom - box.top + gap) / box.height : 0.4;
    gl.viewport(0, 0, width, height);
    gl.uniform2f(at.R, width, height);
    gl.uniform1f(at.T, clock);
    gl.uniform1f(at.uH, Math.max(0.1, Math.min(0.6, horizon)));
    for (const name of NAMES) gl.uniform1f(at[name], now[name]);
    gl.uniform3fv(at.uC, now.color);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  if (gl && prepare()) requestAnimationFrame(draw);
  else canvas.hidden = true;
  return { show: (what) => { wanted = what; } };
})();
