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
    }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "RenderType"="Opaque" }
        Pass
        {
            Tags { "LightMode"="UniversalForward" }
            Cull Back
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            TEXTURE2D(_Height); SAMPLER(sampler_Height);
            TEXTURE2D(_NormalsAO); SAMPLER(sampler_NormalsAO);
            TEXTURE2D(_Classes); SAMPLER(sampler_Classes);
            CBUFFER_START(UnityPerMaterial)
                float _ShowClass;
                float _ExtentM;
                float _HeightMin;
                float _HeightMax;
            CBUFFER_END
            struct Attributes { float4 positionOS : POSITION; float3 normalOS : NORMAL; };
            struct Varyings { float4 positionCS : SV_POSITION; float2 uv : TEXCOORD0; float3 normal : TEXCOORD1; };
            Varyings vert(Attributes v)
            {
                Varyings o;
                o.positionCS = TransformObjectToHClip(v.positionOS.xyz);
                // glTFast stored -x (east), +z (south). Rows retain source north-to-south order.
                o.uv = float2(-v.positionOS.x, v.positionOS.z) / _ExtentM;
                o.normal = v.normalOS;
                return o;
            }
            float3 classColor(uint index)
            {
                if (index == 0u) return float3(0.43,0.34,0.23);
                if (index == 1u) return float3(0.23,0.23,0.21);
                if (index == 2u) return float3(0.35,0.29,0.21);
                if (index == 3u) return float3(0.21,0.26,0.17);
                if (index == 4u) return float3(0.25,0.3,0.17);
                return float3(0.57,0.45,0.29);
            }
            half4 frag(Varyings i) : SV_Target
            {
                if (abs(normalize(i.normal).y) < 0.1) return half4(0.20,0.17,0.14,1);
                float2 code = SAMPLE_TEXTURE2D(_Height, sampler_Height, i.uv).rg;
                float normalizedHeight = dot(code, float2(65280,255)) / 65535;
                float h = lerp(_HeightMin, _HeightMax, normalizedHeight);
                float3 nao = SAMPLE_TEXTURE2D(_NormalsAO, sampler_NormalsAO, i.uv).rgb;
                float2 normalXZ = (2 * nao.rg - 1) * float2(-1,1);
                float3 normal = normalize(float3(normalXZ.x, sqrt(saturate(1-dot(normalXZ,normalXZ))), normalXZ.y));
                float light = 0.58 + 0.42 * saturate(dot(normal, normalize(float3(-0.7,1,-0.5))));
                float3 color = lerp(float3(0.25,0.19,0.12),float3(0.58,0.51,0.40), normalizedHeight);
                if (_ShowClass > 0.5)
                {
                    uint index = (uint)round(SAMPLE_TEXTURE2D(_Classes, sampler_Classes, i.uv).r * 255);
                    color = classColor(index);
                }
                float level = h / 100;
                float contour = 1 - smoothstep(0, max(fwidth(level),0.005), abs(frac(level + 0.5) - 0.5));
                return half4(color * light * lerp(0.65,1.0,nao.b) * (1-0.1*contour),1);
            }
            ENDHLSL
        }
    }
}
