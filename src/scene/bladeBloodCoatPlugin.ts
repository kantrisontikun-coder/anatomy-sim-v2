import {
  type AbstractEngine,
  type Material,
  MaterialPluginBase,
  PBRBaseMaterial,
  type Scene,
  ShaderLanguage,
  type SubMesh,
  type UniformBuffer,
  Vector3,
  Vector4,
} from '@babylonjs/core';

/**
 * Wet blood coating painted directly into the blade's PBR material (no overlay meshes, no UVs).
 *
 * The coating is computed per fragment in WORLD space from the blade tip and axis:
 *   along = dot(tipWorld - positionW, forward)   // metres from the tip back toward the guard
 * so it works the same on straight knives and curved katanas. Fragments with `along <= coatLength`
 * (organic, noise-streaked front) are coated; `coatLength` is clamped below the blade length so blood
 * never reaches the guard/hilt. Where blood covers steel the surface becomes a dielectric
 * (F0 ~ 0.02, metallic 0) with wet roughness 0.06-0.12 and a dark crimson albedo (darker near tip/edge).
 */
export class BladeBloodCoatState {
  /** World-space blade tip */
  readonly tipWorld = new Vector3();
  /** World-space unit axis guard -> tip */
  readonly forwardWorld = new Vector3(0, 0, 1);
  /** World-space unit axis toward the cutting edge */
  readonly edgeWorld = new Vector3(0, 1, 0);
  /** World-space unit blade-flat normal */
  readonly flatWorld = new Vector3(1, 0, 0);
  /** x = coat length from tip (m), y = guard limit from tip (m), z = intensity 0..1, w = noise frequency (1/m) */
  readonly params = new Vector4(0, 0, 0, 90);

  setCoat(coatLengthWorld: number, guardLimitWorld: number, intensity01: number): void {
    const guard = Math.max(0, guardLimitWorld);
    const coat = Math.max(0, Math.min(coatLengthWorld, guard));
    this.params.x = coat;
    this.params.y = guard;
    this.params.z = coat > 1e-4 ? Math.max(0, Math.min(1, intensity01)) : 0;
  }

  clear(): void {
    this.params.x = 0;
    this.params.z = 0;
  }
}

const COAT_DEFINE = 'BLADEBLOODCOAT';

const GLSL_DEFINITIONS = `
#ifdef ${COAT_DEFINE}
float bbHash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float bbNoise(vec2 p){vec2 i=floor(p);vec2 f=fract(p);vec2 u=f*f*(3.0-2.0*f);
return mix(mix(bbHash(i),bbHash(i+vec2(1.0,0.0)),u.x),mix(bbHash(i+vec2(0.0,1.0)),bbHash(i+vec2(1.0,1.0)),u.x),u.y);}
float bbFbm(vec2 p){float v=0.0;float a=0.5;for(int k=0;k<3;k++){v+=a*bbNoise(p);p*=2.03;a*=0.5;}return v;}
vec2 bbCoat(vec3 posW){
  if(bbParams.z<=0.001||bbParams.x<=0.0005){return vec2(0.0);}
  vec3 rel=posW-bbTip;
  float along=-dot(rel,bbFwd);
  if(along>bbParams.y||along<-0.03){return vec2(0.0);}
  float across=dot(rel,bbEdge);
  float side=dot(rel,bbFlat);
  float sc=bbParams.w;
  float n1=bbFbm(vec2(across*sc+side*sc*0.6,along*sc*0.16));
  float n2=bbNoise(vec2(across*sc*2.7+7.3+side*sc*0.8,along*sc*0.06));
  float coat=bbParams.x;
  float front=coat+(n1-0.5)*0.48*min(coat,0.08)+(n2-0.55)*0.62*min(coat,0.065);
  front=min(front,bbParams.y);
  float soft=0.003+0.015*n2;
  float m=1.0-smoothstep(front-soft,front+0.002,along);
  float relA=clamp(along/max(coat,0.001),0.0,1.0);
  float edgeBias=smoothstep(-0.004,0.014,across);
  float patchy=smoothstep(0.16,0.58,n1+0.52*(1.0-relA)+0.28*edgeBias);
  m*=mix(1.0,patchy,smoothstep(0.30,1.0,relA)*0.78);
  float dark=clamp(0.58*(1.0-relA)+0.38*edgeBias+0.32*(n2-0.5),0.0,1.0);
  return vec2(clamp(m,0.0,1.0)*bbParams.z,dark);
}
#endif
`;

/** Injected right after the PBR reflectivity block, before roughness/microSurface are read. */
const GLSL_APPLY = `
#ifdef ${COAT_DEFINE}
vec2 bbC=bbCoat(vPositionW);
if(bbC.x>0.001){
  float bbM=bbC.x;
  vec3 bbWet=mix(vec3(0.24,0.006,0.010),vec3(0.055,0.0015,0.003),bbC.y);
  #ifdef METALLICWORKFLOW
  reflectivityOut.surfaceAlbedo=mix(reflectivityOut.surfaceAlbedo,bbWet,bbM);
  #else
  surfaceAlbedo=mix(surfaceAlbedo,bbWet,bbM);
  #endif
  reflectivityOut.surfaceReflectivityColor=mix(reflectivityOut.surfaceReflectivityColor,vec3(0.024),bbM);
  float bbR=mix(0.04,0.095,clamp(0.22+0.52*bbC.y,0.0,1.0));
  reflectivityOut.roughness=mix(reflectivityOut.roughness,bbR,bbM);
  reflectivityOut.microSurface=1.0-reflectivityOut.roughness;
}
#endif
$0`;

/** Regex anchor in pbr.fragment (minified + dev builds): the point where roughness is read from the block. */
const REFLECTIVITY_ANCHOR =
  '!float\\s+microSurface\\s*=\\s*reflectivityOut\\.microSurface\\s*;';

export class BladeBloodCoatPlugin extends MaterialPluginBase {
  private readonly state: BladeBloodCoatState;

  constructor(material: Material, state: BladeBloodCoatState) {
    super(material, 'BladeBloodCoat', 215, { [COAT_DEFINE]: false }, true, true);
    this.state = state;
  }

  override getClassName(): string {
    return 'BladeBloodCoatPlugin';
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL;
  }

  override prepareDefines(defines: { [key: string]: unknown }, _scene: Scene): void {
    defines[COAT_DEFINE] = true;
  }

  override getUniforms(): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment: string;
  } {
    return {
      ubo: [
        { name: 'bbTip', size: 3, type: 'vec3' },
        { name: 'bbFwd', size: 3, type: 'vec3' },
        { name: 'bbEdge', size: 3, type: 'vec3' },
        { name: 'bbFlat', size: 3, type: 'vec3' },
        { name: 'bbParams', size: 4, type: 'vec4' },
      ],
      fragment: `#ifdef ${COAT_DEFINE}
uniform vec3 bbTip;
uniform vec3 bbFwd;
uniform vec3 bbEdge;
uniform vec3 bbFlat;
uniform vec4 bbParams;
#endif`,
    };
  }

  /** Hard bind runs every draw (even when the material is cached) so the t-driven coat never goes stale. */
  override hardBindForSubMesh(
    uniformBuffer: UniformBuffer,
    _scene: Scene,
    _engine: AbstractEngine,
    _subMesh: SubMesh
  ): void {
    const s = this.state;
    uniformBuffer.updateVector3('bbTip', s.tipWorld);
    uniformBuffer.updateVector3('bbFwd', s.forwardWorld);
    uniformBuffer.updateVector3('bbEdge', s.edgeWorld);
    uniformBuffer.updateVector3('bbFlat', s.flatWorld);
    uniformBuffer.updateVector4('bbParams', s.params);
  }

  override getCustomCode(shaderType: string, shaderLanguage?: ShaderLanguage): { [pointName: string]: string } | null {
    if (shaderType !== 'fragment' || (shaderLanguage !== undefined && shaderLanguage !== ShaderLanguage.GLSL)) {
      return null;
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: GLSL_DEFINITIONS,
      [REFLECTIVITY_ANCHOR]: GLSL_APPLY,
    };
  }
}

/** Attaches one coat plugin per PBR material of a blade model (idempotent per material). */
export function attachBladeBloodCoat(
  materials: readonly (Material | null | undefined)[],
  state: BladeBloodCoatState
): void {
  const seen = new Set<Material>();
  for (const mat of materials) {
    if (!mat || seen.has(mat)) continue;
    seen.add(mat);
    if (!(mat instanceof PBRBaseMaterial)) continue;
    if (mat.pluginManager?.getPlugin('BladeBloodCoat')) continue;
    new BladeBloodCoatPlugin(mat, state);
  }
}
