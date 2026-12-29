import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// The iPhone app's version (ios/Version.xcconfig, written by tooling/versions.mjs): the two apps are the same Melon.
val melonVersion = Regex("MARKETING_VERSION = (\\d+)\\.(\\d+)\\.(\\d+)")
    .find(rootDir.resolve("../ios/Version.xcconfig").readText())!!.destructured.toList().map(String::toInt)
// Melon Cloud, configured as the iPhone app is: the address from ios/Cloud.xcconfig, and this build's key from the
// environment or a Gradle property (never committed). For tests, MELON_ANDROID_CLOUD_URL (or -PmelonCloudUrl) bakes
// in another address, and a debug build also takes MELON_CLOUD_URL at launch.
val namedCloudUrl = providers.gradleProperty("melonCloudUrl")
    .orElse(Regex("MELON_CLOUD_URL = (\\S+)").find(rootDir.resolve("../ios/Cloud.xcconfig").readText())!!
        .groupValues[1].replace("$()", ""))
val cloudUrl = providers.environmentVariable("MELON_ANDROID_CLOUD_URL").orElse(namedCloudUrl).get()
// A release build takes the environment's address only if it is https: a test address left in a shell never ships.
val releaseCloudUrl = providers.environmentVariable("MELON_ANDROID_CLOUD_URL")
    .filter { it.startsWith("https://") }.orElse(namedCloudUrl).get()
val cloudBuildKey = providers.environmentVariable("MELON_ANDROID_CLOUD_BUILD_KEY")
    .orElse(providers.gradleProperty("melonCloudBuildKey")).orElse("").get()
// The upload key, if this machine has it: android/keystore.properties (never committed), or the file that
// MELON_ANDROID_KEYSTORE names (see docs/ANDROID-RELEASE.md). A relative storeFile is read from that file's folder.
val namedKeyFile = providers.environmentVariable("MELON_ANDROID_KEYSTORE").orNull?.takeIf { it.isNotEmpty() }?.let(::File)
require(namedKeyFile == null || namedKeyFile.isFile) { "MELON_ANDROID_KEYSTORE names no file: $namedKeyFile" }
val uploadKeyFile = (namedKeyFile ?: rootDir.resolve("keystore.properties")).absoluteFile
val uploadKey = uploadKeyFile.takeIf { it.exists() }?.let { file ->
    Properties().apply { file.inputStream().use { load(it) } }
}
// Play takes a version code only once, so its last two digits count the builds of one version.
val melonBuild = providers.environmentVariable("MELON_ANDROID_BUILD").orElse("0").get().toInt()
require(melonBuild in 0..99) { "MELON_ANDROID_BUILD is 0 to 99, not $melonBuild" }

android {
    namespace = "surf.melon.mobile"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    ndkVersion = "30.0.16248370"   // strips the Swift libraries and keeps their symbols for crash reports
    defaultConfig {
        applicationId = "surf.melon.mobile"
        minSdk = 28
        targetSdk = 37
        versionName = melonVersion.joinToString(".")
        versionCode = melonVersion.let { (major, minor, patch) -> (major * 1_000_000 + minor * 1_000 + patch) * 100 + melonBuild }
        // x86_64 (emulators, Chromebooks) is added by build-native.sh when it is built.
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        buildConfigField("String", "CLOUD_URL", "\"$cloudUrl\"")
        buildConfigField("String", "CLOUD_BUILD_KEY", "\"$cloudBuildKey\"")
    }
    signingConfigs {
        uploadKey?.let { key ->
            create("upload") {
                storeFile = uploadKeyFile.parentFile.resolve(key.getProperty("storeFile"))
                storePassword = key.getProperty("storePassword")
                keyAlias = key.getProperty("keyAlias")
                keyPassword = key.getProperty("keyPassword")
            }
        }
    }
    buildTypes {
        release {
            buildConfigField("String", "CLOUD_URL", "\"$releaseCloudUrl\"")
            isMinifyEnabled = true
            isShrinkResources = true
            ndk { debugSymbolLevel = "SYMBOL_TABLE" }
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Without the upload key a release build is signed for testing only; the store refuses it.
            signingConfig = signingConfigs.getByName(if (uploadKey != null) "upload" else "debug")
        }
    }
    buildFeatures { compose = true; buildConfig = true }
    sourceSets["main"].assets.directories.add("build/generated/iosAssets")
}

// Pictures and web pages the iOS app owns, copied so there is one source.
val iosAssets = tasks.register<Copy>("iosAssets") {
    val ios = rootDir.resolve("../ios/MelonMobile")
    into(layout.buildDirectory.dir("generated/iosAssets"))
    from(ios.resolve("Assets.xcassets/MelonHero.imageset/MelonHero@3x.png")) { rename { "melon-hero.png" } }
    from(ios.resolve("Assets.xcassets/AppIcon.appiconset/AppIcon.png")) { rename { "app-icon.png" } }
    from(ios.resolve("Notes/emoji-data.json"))
    from(ios.resolve("Notes/Editor")) { into("notes-editor") }
    // What the browser adds to web pages (the iPhone app's own scripts).
    from(ios.resolve("Browser/Scripts")) { into("page-scripts") }
    // The shared translation catalogs (docs/I18N.md).
    from(rootDir.resolve("../packages/i18n/locales")) { include("*.json"); into("locales") }
}
tasks.named("preBuild") { dependsOn(iosAssets) }

dependencies {
    testImplementation("junit:junit:4.13.2")
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended:1.7.8")
    implementation("androidx.lifecycle:lifecycle-process:2.11.1")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.biometric:biometric:1.4.0")
    implementation("androidx.camera:camera-camera2:1.7.0")
    implementation("androidx.camera:camera-lifecycle:1.7.0")
    implementation("androidx.camera:camera-view:1.7.0")
    implementation("com.google.zxing:core:3.6.0")
    implementation("androidx.media3:media3-exoplayer:1.11.2")
    implementation("androidx.media3:media3-ui:1.11.2")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
