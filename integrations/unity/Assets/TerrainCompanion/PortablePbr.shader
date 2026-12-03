Shader "Terrain Companion/Portable PBR"
{
    Properties
    {
        baseColorTexture("Base colour", 2D) = "white" {}
        baseColorFactor("Base colour factor", Color) = (1,1,1,1)
        metallicRoughnessTexture("Metallic and roughness", 2D) = "white" {}
        metallicFactor("Metallic factor", Float) = 1
        roughnessFactor("Roughness factor", Float) = 1
        normalTexture("Tangent normal", 2D) = "bump" {}
        normalTexture_scale("Normal factor", Float) = 1
        occlusionTexture("Occlusion", 2D) = "white" {}
        occlusionTexture_strength("Occlusion strength", Float) = 0
    }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "RenderType"="Opaque" }
        Pass
        {
            Tags { "LightMode"="UniversalForward" }
            Cull Back
            HLSLPROGRAM
            #pragma target 3.0
            #pragma vertex vert
            #pragma fragment frag
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"
            #include "PortableChannels.hlsl"

            TEXTURE2D(baseColorTexture); SAMPLER(sampler_baseColorTexture);
            TEXTURE2D(metallicRoughnessTexture); SAMPLER(sampler_metallicRoughnessTexture);
            TEXTURE2D(normalTexture); SAMPLER(sampler_normalTexture);
            TEXTURE2D(occlusionTexture); SAMPLER(sampler_occlusionTexture);
            CBUFFER_START(UnityPerMaterial)
                float4 baseColorFactor;
                float metallicFactor;
                float roughnessFactor;
                float normalTexture_scale;
                float occlusionTexture_strength;
            CBUFFER_END

            struct Attributes
            {
                float4 positionOS : POSITION;
                float3 normalOS : NORMAL;
                float4 tangentOS : TANGENT;
                float2 uv : TEXCOORD0;
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float3 positionWS : TEXCOORD0;
                float3 normalWS : TEXCOORD1;
                float4 tangentWS : TEXCOORD2;
                float2 uv : TEXCOORD3;
            };

            Varyings vert(Attributes vertex)
            {
                Varyings output;
                VertexPositionInputs position = GetVertexPositionInputs(vertex.positionOS.xyz);
                output.positionCS = position.positionCS;
                output.positionWS = position.positionWS;
                output.normalWS = TransformObjectToWorldNormal(vertex.normalOS);
                output.tangentWS = float4(TransformObjectToWorldDir(vertex.tangentOS.xyz),
                    vertex.tangentOS.w * GetOddNegativeScale());
                output.uv = vertex.uv;
                return output;
            }

            half4 frag(Varyings input) : SV_Target
            {
                const float3 normal = normalize(input.normalWS);
                const float3 tangent = normalize(input.tangentWS.xyz);
                const float3 bitangent = cross(normal, tangent) * input.tangentWS.w;
                const float3 mapped = TangentNormal(
                    SAMPLE_TEXTURE2D(normalTexture, sampler_normalTexture, input.uv).rgb, normalTexture_scale);
                const float3 normalWS = normalize(mul(mapped, float3x3(tangent, bitangent, normal)));
                const float2 channels = MetallicSmoothness(
                    SAMPLE_TEXTURE2D(metallicRoughnessTexture, sampler_metallicRoughnessTexture, input.uv).gb,
                    roughnessFactor, metallicFactor);

                SurfaceData surface = (SurfaceData)0;
                surface.albedo = SAMPLE_TEXTURE2D(baseColorTexture, sampler_baseColorTexture, input.uv).rgb * baseColorFactor.rgb;
                surface.metallic = channels.x;
                surface.smoothness = channels.y;
                surface.normalTS = mapped;
                surface.occlusion = Occlusion(SAMPLE_TEXTURE2D(occlusionTexture, sampler_occlusionTexture, input.uv).r,
                                              occlusionTexture_strength);
                surface.alpha = 1;
                InputData lighting = (InputData)0;
                lighting.positionWS = input.positionWS;
                lighting.positionCS = input.positionCS;
                lighting.normalWS = normalWS;
                lighting.viewDirectionWS = GetWorldSpaceNormalizeViewDir(input.positionWS);
                lighting.normalizedScreenSpaceUV = GetNormalizedScreenSpaceUV(input.positionCS);
                lighting.bakedGI = max(half3(.14,.14,.14), SampleSH(normalWS));
                lighting.shadowMask = half4(1,1,1,1);
                return UniversalFragmentPBR(lighting, surface);
            }
            ENDHLSL
        }
    }
}
