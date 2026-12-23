plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

android {
    namespace = "surf.melon.mobile"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    defaultConfig {
        applicationId = "surf.melon.mobile"
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "0.1"
        // x86_64 (emulators, Chromebooks) is added by build-native.sh when it is built.
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName("debug")   // TODO(release): the upload key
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
}
tasks.named("preBuild") { dependsOn(iosAssets) }

dependencies {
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
