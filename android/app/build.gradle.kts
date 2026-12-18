plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// CI puts the signing key at android/release.p12 and the password in KEYSTORE_PASSWORD.
// Without them (a local build) the APK is signed with the debug key instead.
val keystore = rootProject.file("release.p12")
val keystorePassword: String? = System.getenv("KEYSTORE_PASSWORD")
val canSignRelease = keystore.exists() && !keystorePassword.isNullOrEmpty()

android {
    namespace = "com.bradymholt.pivoice"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.bradymholt.pivoice"
        minSdk = 29
        targetSdk = 35
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        versionName = "0.1.$versionCode"
    }

    signingConfigs {
        create("release") {
            if (canSignRelease) {
                storeFile = keystore
                storeType = "pkcs12"
                storePassword = keystorePassword
                keyAlias = "pivoice"
                keyPassword = keystorePassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (canSignRelease) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
