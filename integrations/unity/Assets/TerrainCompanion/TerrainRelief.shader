Shader "Terrain Companion/Relief"
{
    Properties
    {
        _Height("Packed height", 2D) = "black" {}
        _NormalsAO("Normals and occlusion", 2D) = "white" {}
        _Classes("Source class", 2D) = "black" {}
        _ShowClass("Class view", Float) = 0
        _ExtentM("Source extent metres", Float) = 10240
        _HeightMin("Min source altitude", Float) = 0
        _HeightMax("Max source altitude", Float) = 1
        _Exaggeration("Vertical exaggeration", Float) = 1.5
        _RampT("Ramp positions", Vector) = (0,.35,.7,1)
        _Ramp0("Low terrain", Vector) = (0,0,0,0)
        _Ramp1("Low middle terrain", Vector) = (0,0,0,0)
        _Ramp2("High middle terrain", Vector) = (0,0,0,0)
        _Ramp3("High terrain", Vector) = (1,1,1,1)
        _Class0("Source class 0", Vector) = (0,0,0,0)
        _Class1("Source class 1", Vector) = (0,0,0,0)
        _Class2("Source class 2", Vector) = (0,0,0,0)
        _Class3("Source class 3", Vector) = (0,0,0,0)
        _Class4("Source class 4", Vector) = (0,0,0,0)
        _Class5("Source class 5", Vector) = (0,0,0,0)
        _Class6("Source class 6", Vector) = (0,0,0,0)
        _Class7("Source class 7", Vector) = (0,0,0,0)
        _LineColor("Contour colour", Vector) = (0,0,0,0)
        _PlinthColor("Terrain wall colour", Vector) = (0,0,0,0)
        _Shading("Base, gain, limit and AO floor", Vector) = (.25,.75,1.3,.35)
        _LineAlpha("Minor and index opacity", Vector) = (.45,.8,0,0)
        _Contours("Show contours", Float) = 1
    }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "RenderType"="Opaque" }
        Pass
        {
            Tags { "LightMode"="UniversalForward" }
            Cull Back
            HLSLPROGRAM
            #pragma target 3.5
            #pragma vertex vert
            #pragma fragment frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "PortableChannels.hlsl"
            TEXTURE2D(_Height); SAMPLER(sampler_Height);
            TEXTURE2D(_NormalsAO); SAMPLER(sampler_NormalsAO);
            TEXTURE2D(_Classes); SAMPLER(sampler_Classes);
            CBUFFER_START(UnityPerMaterial)
                float _ShowClass, _ExtentM, _HeightMin, _HeightMax, _Exaggeration, _Contours;
                float4 _RampT, _Ramp0, _Ramp1, _Ramp2, _Ramp3;
                float4 _Class0, _Class1, _Class2, _Class3, _Class4, _Class5, _Class6, _Class7;
                float4 _LineColor, _PlinthColor, _Shading, _LineAlpha;
            CBUFFER_END

            struct Attributes { float4 positionOS : POSITION; };
            struct Varyings { float4 positionCS : SV_POSITION; float3 tl : TEXCOORD0; };

            Varyings vert(Attributes vertex)
            {
                Varyings result;
                result.positionCS = TransformObjectToHClip(vertex.positionOS.xyz);
                result.tl = vertex.positionOS.xyz * float3(-1,1,1);
                return result;
            }

            float3 Ramp(float height)
            {
                if (height < _RampT.y) return lerp(_Ramp0.rgb, _Ramp1.rgb, saturate((height-_RampT.x)/(_RampT.y-_RampT.x)));
                if (height < _RampT.z) return lerp(_Ramp1.rgb, _Ramp2.rgb, saturate((height-_RampT.y)/(_RampT.z-_RampT.y)));
                return lerp(_Ramp2.rgb, _Ramp3.rgb, saturate((height-_RampT.z)/(_RampT.w-_RampT.z)));
            }

            float3 ClassColor(uint index)
            {
                if (index == 0u) return _Class0.rgb;
                if (index == 1u) return _Class1.rgb;
                if (index == 2u) return _Class2.rgb;
                if (index == 3u) return _Class3.rgb;
                if (index == 4u) return _Class4.rgb;
                if (index == 5u) return _Class5.rgb;
                if (index == 6u) return _Class6.rgb;
                return _Class7.rgb;
            }

            float Line(float level, float width)
            {
                float spread = fwidth(level);
                float distance = abs(frac(level - 0.5) - 0.5) / max(spread, 1e-6);
                return (1 - smoothstep(width - 0.5, width + 0.5, distance)) *
                    (1 - smoothstep(0.25, 0.5, spread));
            }

            half4 frag(Varyings input) : SV_Target
            {
                const float3 geometric = normalize(cross(ddx(input.tl), ddy(input.tl)));
                if (abs(geometric.y) < 0.02) return half4(_PlinthColor.rgb, 1);
                const float2 uv = clamp(input.tl.xz / _ExtentM, 0.5 / 1024, 1 - 0.5 / 1024);
                const float2 packed = SAMPLE_TEXTURE2D_LOD(_Height, sampler_Height, uv, 0).rg;
                const float height = NormalizedHeight(packed);
                const float metres = lerp(_HeightMin, _HeightMax, height);
                const float3 nao = SAMPLE_TEXTURE2D(_NormalsAO, sampler_NormalsAO, uv).rgb;
                const float3 normal = SourceNormal(nao.rg, _Exaggeration);
                const float shade = max(dot(normal, float3(-.5,.70710678,-.5)),0) / .70710678;
                const float3 baseColor = _ShowClass > .5 ?
                    ClassColor(SourceClass(SAMPLE_TEXTURE2D_LOD(_Classes, sampler_Classes, uv, 0).r)) : Ramp(height);
                const float3 lit = baseColor * lerp(_Shading.w,1,nao.b) * clamp(_Shading.x + _Shading.y * shade, 0, _Shading.z);
                const float minor = Line(metres / 20, .75);
                const float index = Line(metres / 100, 1.25);
                float3 color = lerp(lit, _LineColor.rgb, _Contours * _LineAlpha.x * minor * (1-index));
                color = lerp(color, _LineColor.rgb, _Contours * _LineAlpha.y * index);
                return half4(saturate(color), 1);
            }
            ENDHLSL
        }
    }
}
