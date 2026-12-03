Shader "Hidden/Terrain Companion/Parity Swatches"
{
    Properties
    {
        _Source("Canonical data samples", 2D) = "black" {}
        _ColorSource("sRGB samples", 2D) = "black" {}
    }
    SubShader
    {
        Pass
        {
            ZTest Always ZWrite Off Cull Off
            HLSLPROGRAM
            #pragma target 3.5
            #pragma vertex vert_img
            #pragma fragment frag
            #pragma multi_compile_local __ PARITY_SWATCH
            #include "UnityCG.cginc"
            #include "PortableChannels.hlsl"
            sampler2D _Source, _ColorSource;

            float4 frag(v2f_img input) : SV_Target
            {
                #ifndef PARITY_SWATCH
                return float4(1,0,1,1);
                #else
                float strip = input.uv.y * 5;
                float2 uv = float2(input.uv.x, frac(strip));
                float4 data = tex2D(_Source, uv);
                if (strip < 1)
                {
                    uint height = (uint)round(NormalizedHeight(data.rg) * 65535);
                    return float4(height >> 8, height & 255, SourceClass(data.b), 255) / 255;
                }
                if (strip < 2) return float4(TangentNormal(data.rgb, .5) * .5 + .5, 1);
                if (strip < 3) return float4(MetallicSmoothness(data.gb, .75, .5), Occlusion(data.a,.25), 1);
                if (strip < 4) return tex2D(_ColorSource, uv);
                return float4(SourceNormal(data.rg, 1.5) * .5 + .5, data.a);
                #endif
            }
            ENDHLSL
        }
    }
}
