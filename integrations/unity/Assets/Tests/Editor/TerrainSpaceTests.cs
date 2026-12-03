using System;
using NUnit.Framework;
using UnityEngine;

namespace TerrainCompanion.Tests
{
    public class TerrainSpaceTests
    {
        [Test]
        public void SourceAxesAndInverseAreIndependentOfTableScale()
        {
            var source = new Vector3(33, 87, 246);
            var converted = TerrainSpace.FromSource(source);
            Assert.That(converted, Is.EqualTo(new Vector3(-33, 87, 246)));
            Assert.That(TerrainSpace.IntoSource(converted), Is.EqualTo(source));
        }

        [Test]
        public void TableProjectionPreservesSourceUnitAndSeparateExaggeration()
        {
            var local = TerrainSpace.TablePoint(new Vector3(8000, 300, 2400), 10240, 100, 8000, 1.5f);
            Assert.That(Vector3.Distance(local, new Vector3(-0.36f, 0.0475f, -0.34f)), Is.LessThan(0.000001f));
            Assert.Throws<ArgumentException>(() => TerrainSpace.TablePoint(Vector3.one, 10240, 100, 0, 1));
        }

        [TestCase(0, 0, -1)]
        [TestCase(90, -1, 0)]
        [TestCase(180, 0, 1)]
        [TestCase(270, 1, 0)]
        public void CardinalHeadingMatchesSourceConvention(float heading, float x, float z)
        {
            var forward = TerrainSpace.Heading(heading) * Vector3.forward;
            Assert.That(Vector3.Distance(forward, new Vector3(x, 0, z)), Is.LessThan(0.000001f));
        }

        [Test]
        public void DecodeExactHeightCodeAndCanonicalClassRow()
        {
            Assert.That(TerrainSpace.PackedHeight(0x12, 0x34), Is.EqualTo(4660));
            Assert.That(TerrainSpace.HeightMetres(65535, 120, 500), Is.EqualTo(500));
            Assert.That(TerrainSpace.ClassAt(new byte[] { 0, 2, 4, 1, 5, 3 }, 3, 2, 0, 1), Is.EqualTo(1));
            Assert.That(TerrainSpace.ClassAt(new byte[] { 0, 2, 4, 1, 5, 3 }, 3, 2, 2, 0), Is.EqualTo(4));
            Assert.Throws<ArgumentException>(() => TerrainSpace.ClassAt(new byte[] { 1 }, 3, 2, 0, 1));
        }
    }
}
