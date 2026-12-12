plugins {
    id("com.android.application")
}

android {
    namespace = "com.dapurcalc.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.dapurcalc.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "2.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
        debug {
            applicationIdSuffix = ""
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// Keep APK web assets automatically synced from repo root before every build
val syncWebAssets by tasks.registering(Copy::class) {
    from(rootProject.projectDir.parentFile) {
        include(
            "index.html",
            "styles.css",
            "app.js",
            "parser.js",
            "optimizer.js",
            "porto.js",
            "market.js",
            "manifest.webmanifest",
            "icons/**"
        )
    }
    into(layout.projectDirectory.dir("src/main/assets/www"))
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.18.0")
}
