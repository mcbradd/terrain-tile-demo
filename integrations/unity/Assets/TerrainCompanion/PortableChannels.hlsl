#ifndef TERRAIN_COMPANION_PORTABLE_CHANNELS
#define TERRAIN_COMPANION_PORTABLE_CHANNELS

float NormalizedHeight(float2 packed)
{
    return dot(packed, float2(65280, 255)) / 65535;
}

uint SourceClass(float sampled)
{
    return (uint)round(sampled * 255);
}

float3 SourceNormal(float2 encodedXZ, float exaggeration)
{
    float2 xz = encodedXZ * 2 - 1;
    float y = sqrt(saturate(1 - dot(xz, xz)));
    return normalize(float3(xz.x * exaggeration, y, xz.y * exaggeration));
}

float3 TangentNormal(float3 rgb, float strength)
{
    return (rgb * 2 - 1) * float3(strength, strength, 1);
}

float2 MetallicSmoothness(float2 roughnessMetallic, float roughnessFactor, float metallicFactor)
{
    return float2(roughnessMetallic.y * metallicFactor, 1 - roughnessMetallic.x * roughnessFactor);
}

float Occlusion(float occlusion, float strength)
{
    return lerp(1, occlusion, strength);
}

#endif
