module.exports = {
  dependencies: {
    expo: {
      platforms: {
        // Expo SDK 53 can miss its package-level override through pnpm links.
        android: { packageImportPath: "import expo.modules.ExpoModulesPackage;" },
      },
    },
  },
};
