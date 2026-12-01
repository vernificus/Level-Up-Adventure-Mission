import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile
} from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  setDoc,
  serverTimestamp,
  onSnapshot,
  arrayUnion,
  arrayRemove
} from "firebase/firestore";
import { auth, db, storage } from "./firebase";
import { ref as storageRef, uploadString, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import { LEVELS, GUILDS, DEFAULT_10_GUILDS, DEFAULT_15_GUILDS, DEFAULT_STEM_SUPPLIES, GUILD_LEVELS, GUILD_CHALLENGES, BOSS_CHALLENGES, DEFAULT_PATHS, PATH_COLORS, getGuildLevelInfo, getHighFiveCooldownStatus } from "../data/gameData";
import { calculateLevelAndBonusCoins, calculatePathMastersProgress, isSubmissionAfterReset, isStudentInSubmission } from "../utils/gameUtils.js";
import {
  generateStoragePath,
  isMediaPayload,
  shouldPruneSubmission,
  calculateClassStorageUsage,
  DEFAULT_PRUNE_AGE_DAYS
} from "../utils/storageUtils.js";
import { isAdminUser } from "../utils/authUtils.js";

export const realBackend = {
  // ================= TEACHER AUTH =================
  async loginTeacher(email, password) {
    try {
      const userCredential = await signInWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;
      let role = 'teacher';
      let organizationId = null;
      let organizationName = '';

      if (isAdminUser(user)) {
        role = 'admin';
      }

      try {
        const docSnap = await getDoc(doc(db, "teachers", user.uid));
        if (docSnap.exists()) {
          const data = docSnap.data();
          if (data.role) role = data.role;
          if (data.organizationId) organizationId = data.organizationId;
          if (data.organizationName) organizationName = data.organizationName;
        }

        // Always ensure elevated admin has admin role persisted in Firestore
        if (isAdminUser(user)) {
          role = 'admin';
          await setDoc(doc(db, "teachers", user.uid), {
            name: user.displayName || 'Matthew Harbert',
            email: user.email,
            role: 'admin',
            updatedAt: serverTimestamp()
          }, { merge: true });
        }
      } catch (e) {
        console.error("Error fetching teacher profile:", e);
      }

      return {
        id: user.uid,
        email: user.email,
        name: user.displayName || email.split('@')[0],
        role,
        organizationId,
        organizationName
      };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async registerTeacher(name, email, password, organizationId = null, organizationName = '') {
    try {
      const userCredential = await createUserWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;

      await updateProfile(user, { displayName: name });

      const isDefaultAdmin = isAdminUser({ email });
      const assignedRole = isDefaultAdmin ? 'admin' : 'teacher';

      const teacherData = {
        name,
        email,
        role: assignedRole,
        organizationId: organizationId || null,
        organizationName: organizationName || '',
        createdAt: serverTimestamp()
      };

      await setDoc(doc(db, "teachers", user.uid), teacherData);

      // Increment teacher count on organization if linked
      if (organizationId) {
        try {
          const orgRef = doc(db, "organizations", organizationId);
          const orgSnap = await getDoc(orgRef);
          if (orgSnap.exists()) {
            const count = orgSnap.data().teacherCount || 0;
            await updateDoc(orgRef, { teacherCount: count + 1 });
          }
        } catch (e) {
          console.error("Error updating org teacher count:", e);
        }
      }

      return {
        id: user.uid,
        email: user.email,
        name: name,
        role: 'teacher',
        organizationId,
        organizationName
      };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  // ================= CLASS MANAGEMENT =================
  async getClasses(teacherId) {
    try {
      // Get classes owned by this teacher
      const ownedQuery = query(collection(db, "classes"), where("teacherId", "==", teacherId));
      const ownedSnapshot = await getDocs(ownedQuery);
      const classes = [];
      ownedSnapshot.forEach((d) => {
        classes.push({ id: d.id, ...d.data() });
      });

      // Get classes where this teacher is a co-teacher
      const coQuery = query(collection(db, "classes"), where("coTeacherIds", "array-contains", teacherId));
      const coSnapshot = await getDocs(coQuery);
      coSnapshot.forEach((d) => {
        // Avoid duplicates
        if (!classes.find(c => c.id === d.id)) {
          classes.push({ id: d.id, ...d.data(), isCoTeacher: true });
        }
      });

      return classes;
    } catch (error) {
      console.error("Error getting classes: ", error);
      return [];
    }
  },

  async createStudent(classId, name, password) {
    try {
      // Check if student exists in this class with this name
      const q = query(
        collection(db, "students"),
        where("classId", "==", classId),
        where("name", "==", name)
      );
      const snapshot = await getDocs(q);

      if (!snapshot.empty) throw new Error("Student already exists");

      const newStudent = {
        classId,
        name,
        password, // In production, hash this!
        xp: 0,
        coins: 100,
        completedActivities: [],
        completedBossChallenges: [],
        currentStreak: 0,
        lastActivityDate: null,
        streakShieldActive: false,
        unlockedAchievements: [],
        guild: null,
        guildXpContributed: 0,
        claimedGuildChallenges: [],
        avatar: { color: 'default', hat: 'none', accessory: 'none', face: 'happy' },
        ownedItems: ['default', 'none', 'happy'],
        dailyQuestCompleted: false,
        lastDailyQuestDate: null,
        mysteryBoxesOpened: 0,
        pendingMysteryBoxes: 0,
        doubleXpActive: false,
        totalActivitiesCompleted: 0,
        collaborationCount: 0,
        pathCompletions: {},
        lastActivityReset: new Date().toISOString(),
        createdAt: serverTimestamp()
      };

      const docRef = await addDoc(collection(db, "students"), newStudent);

      // Update count
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (classSnap.exists()) {
        const count = classSnap.data().studentCount || 0;
        await updateDoc(classRef, { studentCount: count + 1 });
      }

      return { id: docRef.id, ...newStudent };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async loginStudent(classId, studentId, password) {
    try {
      const docRef = doc(db, "students", studentId);
      const docSnap = await getDoc(docRef);

      if (!docSnap.exists()) throw new Error("Student not found");

      const student = docSnap.data();

      if (student.classId !== classId) throw new Error("Invalid class for this student");
      
      // Check if class is archived
      const classDoc = await getDoc(doc(db, "classes", classId));
      if (classDoc.exists() && classDoc.data().archived) {
        throw new Error("This class has been archived by the teacher. Please contact your teacher for assistance.");
      }

      // Check password (simple string check for now)
      if (student.password && student.password !== password) {
        throw new Error("Incorrect password");
      }

      // Note: If no password set (legacy students), we might allow it or require setting one.
      // For this feature, we assume passwords are set via RosterManager.

      return { id: docSnap.id, ...student, role: 'student' };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async createClass(teacherId, className, organizationId = null) {
    try {
      let code;
      let isUnique = false;

      while (!isUnique) {
        code = Math.random().toString(36).substring(2, 8).toUpperCase();
        const q = query(collection(db, "classes"), where("code", "==", code));
        const snapshot = await getDocs(q);
        if (snapshot.empty) isUnique = true;
      }

      let orgId = organizationId;
      if (organizationId === 'personal' || organizationId === 'none') {
        orgId = null;
      } else if (!orgId && organizationId === undefined) {
        try {
          const tDoc = await getDoc(doc(db, "teachers", teacherId));
          if (tDoc.exists() && tDoc.data().organizationId) {
            orgId = tDoc.data().organizationId;
          }
        } catch (e) {
          console.error("Could not fetch teacher org for class:", e);
        }
      }

      let defaultActivities = null;
      let defaultCatNames = null;
      let defaultCatSubtitles = null;

      // Default to the FIRST template created in that organization if available
      if (orgId) {
        try {
          const templates = await this.getOrgTemplates(orgId);
          if (templates && templates.length > 0) {
            const firstTemplate = templates[0];
            defaultActivities = firstTemplate.activities || null;
            defaultCatNames = firstTemplate.categoryNames || null;
            defaultCatSubtitles = firstTemplate.categorySubtitles || null;
          }
        } catch (e) {
          console.error("Could not fetch org templates for default class setup:", e);
        }
      }

      const newClass = {
        teacherId,
        organizationId: orgId || null,
        name: className,
        code,
        studentCount: 0,
        activities: defaultActivities,
        categoryNames: defaultCatNames,
        categorySubtitles: defaultCatSubtitles,
        createdAt: serverTimestamp()
      };

      const docRef = await addDoc(collection(db, "classes"), newClass);

      if (orgId) {
        try {
          const orgRef = doc(db, "organizations", orgId);
          const orgSnap = await getDoc(orgRef);
          if (orgSnap.exists()) {
            const count = orgSnap.data().classCount || 0;
            await updateDoc(orgRef, { classCount: count + 1 });
          }
        } catch (e) {
          console.error("Error updating org class count:", e);
        }
      }

      return { id: docRef.id, ...newClass };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async getClass(classId) {
    try {
      const docSnap = await getDoc(doc(db, "classes", classId));
      if (docSnap.exists()) {
        const data = docSnap.data();
        let teacherName = data.teacherName || "Teacher";
        if (!data.teacherName && data.teacherId) {
          try {
            const tDoc = await getDoc(doc(db, "teachers", data.teacherId));
            if (tDoc.exists()) {
              teacherName = tDoc.data().name || tDoc.data().email || "Teacher";
            }
          } catch (e) {
            // ignore
          }
        }
        return { id: docSnap.id, ...data, teacherName };
      }
      return null;
    } catch (error) {
      console.error("Error getting class:", error);
      return null;
    }
  },

  async updateClass(classId, updates) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, {
        ...updates,
        updatedAt: serverTimestamp()
      });
      return { id: classId, ...updates };
    } catch (error) {
      console.error("Error updating class:", error);
      throw error;
    }
  },

  async updateClassName(classId, newName) {
    if (!newName || !newName.trim()) {
      throw new Error("Class name cannot be empty");
    }
    return await this.updateClass(classId, { name: newName.trim() });
  },

  async updateClassOrganization(classId, newOrgId) {
    try {
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (!classSnap.exists()) {
        throw new Error("Class not found");
      }
      const oldOrgId = classSnap.data().organizationId || null;
      const targetOrgId = (!newOrgId || newOrgId === 'none' || newOrgId === 'personal') ? null : newOrgId;

      await updateDoc(classRef, {
        organizationId: targetOrgId,
        updatedAt: serverTimestamp()
      });

      // Update class counts on organizations if changed
      if (oldOrgId !== targetOrgId) {
        if (oldOrgId) {
          try {
            const oldOrgRef = doc(db, "organizations", oldOrgId);
            const oldSnap = await getDoc(oldOrgRef);
            if (oldSnap.exists()) {
              const count = Math.max(0, (oldSnap.data().classCount || 1) - 1);
              await updateDoc(oldOrgRef, { classCount: count });
            }
          } catch (e) {
            console.error("Error decrementing old org class count:", e);
          }
        }
        if (targetOrgId) {
          try {
            const newOrgRef = doc(db, "organizations", targetOrgId);
            const newSnap = await getDoc(newOrgRef);
            if (newSnap.exists()) {
              const count = (newSnap.data().classCount || 0) + 1;
              await updateDoc(newOrgRef, { classCount: count });
            }
          } catch (e) {
            console.error("Error incrementing new org class count:", e);
          }
        }
      }

      return { id: classId, organizationId: targetOrgId };
    } catch (error) {
      console.error("Error updating class organization:", error);
      throw error;
    }
  },

  async deleteClass(classId) {
    try {
      await deleteDoc(doc(db, "classes", classId));
      return true;
    } catch (error) {
      console.error("Error deleting class:", error);
      throw error;
    }
  },

  async archiveClass(classId) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, {
        archived: true,
        archivedAt: serverTimestamp()
      });
      return true;
    } catch (error) {
      console.error("Error archiving class:", error);
      throw error;
    }
  },

  async unarchiveClass(classId) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, {
        archived: false,
        archivedAt: null
      });
      return true;
    } catch (error) {
      console.error("Error unarchiving class:", error);
      throw error;
    }
  },

  async getClassByCode(code) {
    const q = query(collection(db, "classes"), where("code", "==", code));
    const snapshot = await getDocs(q);

    if (snapshot.empty) throw new Error('Class not found');

    const classDoc = snapshot.docs[0];
    const classData = classDoc.data();

    if (classData.archived) {
      throw new Error('This class has been archived by the teacher. Please contact your teacher for assistance.');
    }

    let teacherName = "Unknown";
    try {
      const teacherDoc = await getDoc(doc(db, "teachers", classData.teacherId));
      if (teacherDoc.exists()) {
        teacherName = teacherDoc.data().name;
      }
    } catch (e) {
      console.log("Could not fetch teacher details", e);
    }

    return { id: classDoc.id, ...classData, teacherName };
  },

  async getStudents(classId) {
    try {
      const q = query(collection(db, "students"), where("classId", "==", classId));
      const querySnapshot = await getDocs(q);
      const students = [];
      querySnapshot.forEach((doc) => {
        students.push({ id: doc.id, ...doc.data() });
      });
      return students;
    } catch (error) {
      console.error("Error getting students:", error);
      return [];
    }
  },

  // ================= ACTIVITIES =================
  async saveClassActivities(classId, activities) {
    if (!classId || typeof classId !== 'string') {
      throw new Error("A valid Class ID is required to save activities.");
    }
    try {
      const sanitizedActivities = (activities || []).map((path, idx) => ({
        id: path.id || '',
        title: path.title || '',
        subtitle: path.subtitle || '',
        icon: path.icon || 'BookOpen',
        color: PATH_COLORS[idx % PATH_COLORS.length] || path.color || 'bg-blue-600',
        options: (path.options || []).map(opt => {
          const cleanOpt = {
            id: opt.id || `opt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            title: opt.title || 'Untitled Activity',
            desc: opt.desc || '',
            type: opt.type || 'Low Tech',
            xp: typeof opt.xp === 'number' ? opt.xp : (parseInt(opt.xp) || 100),
            steps: Array.isArray(opt.steps)
              ? opt.steps.map(s => {
                  if (typeof s === 'string') return { text: s };
                  const cleanStep = { text: s?.text || '' };
                  if (s?.link) cleanStep.link = s.link;
                  if (s?.linkText) cleanStep.linkText = s.linkText;
                  return cleanStep;
                })
              : [{ text: '' }],
            proTip: opt.proTip || ''
          };
          if (opt.categoryTag) cleanOpt.categoryTag = opt.categoryTag;
          return cleanOpt;
        })
      }));
      await updateDoc(doc(db, "classes", classId), { activities: sanitizedActivities });
      return true;
    } catch (error) {
      console.error("Error saving activities:", error);
      throw error;
    }
  },

  async getClassActivities(classId) {
    try {
      const docSnap = await getDoc(doc(db, "classes", classId));
      if (docSnap.exists() && docSnap.data().activities) {
        return docSnap.data().activities;
      }
      return null;
    } catch (error) {
      console.error("Error fetching activities:", error);
      return null;
    }
  },

  // ================= ACTIVITY LIBRARY =================
  async publishActivity(activity, organizationId = null, organizationName = '') {
    try {
      // Get current user to add as author
      const user = auth.currentUser;
      if (!user) throw new Error("Must be logged in to publish activities to the library");

      // Check the user list ('teachers' collection) for the user's assigned organization
      let userOrgId = null;
      let userOrgName = '';
      let isUserAdmin = false;

      try {
        const teacherDoc = await getDoc(doc(db, "teachers", user.uid));
        if (teacherDoc.exists()) {
          const tData = teacherDoc.data();
          userOrgId = tData.organizationId || null;
          userOrgName = tData.organizationName || '';
          isUserAdmin = isAdminUser({ ...user, role: tData.role });
        }
      } catch (e) {
        console.warn("Could not load user profile from teachers collection:", e);
      }

      // Default to the organization the user is assigned to in the user list!
      let orgId = userOrgId;
      let orgName = userOrgName;

      // If user has no assigned organization (e.g. unassigned admin), fall back to passed org
      if (!orgId && isUserAdmin && organizationId && typeof organizationId === 'string' && organizationId.trim() !== '') {
        orgId = organizationId.trim();
        orgName = organizationName || '';
      }

      if (orgId && !orgName) {
        try {
          const orgDoc = await getDoc(doc(db, "organizations", orgId));
          if (orgDoc.exists()) {
            orgName = orgDoc.data().name || '';
          }
        } catch (e) {
          // ignore lookup error
        }
      }

      if (!orgId) {
        throw new Error("Cannot publish activity: Your account is not assigned to an organization in the user list.");
      }

      // Sanitize fields to ensure Firestore compatibility (no undefined properties)
      const newActivity = {
        title: activity.title || "Untitled Activity",
        desc: activity.desc || "",
        type: activity.type || "Low Tech",
        categoryTag: activity.categoryTag || activity.pathTitle || "",
        xp: Number(activity.xp) || 100,
        steps: Array.isArray(activity.steps)
          ? activity.steps.map(s => {
              if (typeof s === 'string') return { text: s };
              const cleanStep = { text: s?.text || '' };
              if (s?.link) cleanStep.link = s.link;
              if (s?.linkText) cleanStep.linkText = s.linkText;
              return cleanStep;
            })
          : [{ text: '' }],
        proTip: activity.proTip || "",
        authorId: user.uid,
        authorName: user.displayName || user.email?.split('@')[0] || "Teacher",
        organizationId: orgId,
        organizationName: orgName,
        publishedAt: serverTimestamp()
      };
      const docRef = await addDoc(collection(db, "activity_library"), newActivity);
      return { id: docRef.id, ...newActivity };
    } catch (error) {
      console.error("Error publishing activity:", error);
      throw error;
    }
  },

  async getPublicActivities(organizationId = null) {
    try {
      const user = auth.currentUser;
      let userOrgId = null;
      let isUserAdmin = false;

      if (user) {
        try {
          const teacherDoc = await getDoc(doc(db, "teachers", user.uid));
          if (teacherDoc.exists()) {
            const tData = teacherDoc.data();
            userOrgId = tData.organizationId || null;
            isUserAdmin = isAdminUser({ ...user, role: tData.role });
          }
        } catch (e) {
          console.warn("Could not load user profile in getPublicActivities:", e);
        }
        if (isAdminUser(user)) {
          isUserAdmin = true;
        }
      }

      // Target organization determination:
      let targetOrgId = null;
      if (organizationId && typeof organizationId === 'string' && organizationId.trim() !== '') {
        targetOrgId = organizationId.trim();
      } else if (!isUserAdmin) {
        // Non-admin teachers can ONLY see activities for their assigned organization
        targetOrgId = userOrgId;
      } else {
        targetOrgId = userOrgId;
      }

      // If no valid organization is resolved, return empty list (activities are strictly private to organizations)
      if (!targetOrgId) {
        return [];
      }

      const q = query(collection(db, "activity_library"), where("organizationId", "==", targetOrgId));
      const querySnapshot = await getDocs(q);
      const activities = [];
      querySnapshot.forEach((docSnap) => {
        const data = docSnap.data();
        activities.push({
          id: docSnap.id,
          title: data.title || "Untitled Activity",
          desc: data.desc || "",
          type: data.type || "Low Tech",
          categoryTag: data.categoryTag || "",
          xp: typeof data.xp === 'number' ? data.xp : 100,
          steps: Array.isArray(data.steps) ? data.steps : [{ text: '' }],
          proTip: data.proTip || "",
          authorName: data.authorName || "Teacher",
          authorId: data.authorId || "",
          organizationId: data.organizationId || null,
          organizationName: data.organizationName || "",
          publishedAt: data.publishedAt || null
        });
      });
      return activities;
    } catch (error) {
      console.error("Error fetching library activities:", error);
      return [];
    }
  },

  async deleteLibraryActivity(activityId) {
    try {
      await deleteDoc(doc(db, "activity_library", activityId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting library activity:", error);
      throw error;
    }
  },

  // ================= STUDENT AUTH =================
  async joinClass(classCode, username) {
    // Deprecated legacy join (creates student on fly)
    // We keep this for backward compatibility if needed,
    // OR we change this to just "Get Class Info" for the new flow.
    // The new flow uses `getClassByCode` then `loginStudent`.
    return this.getClassByCode(classCode);
  },

  async getStudent(studentId) {
    try {
      const docRef = doc(db, "students", studentId);
      const docSnap = await getDoc(docRef);
      if (docSnap.exists()) {
        return { id: docSnap.id, ...docSnap.data() };
      }
      return null;
    } catch (error) {
      console.error("Error getting student:", error);
      return null;
    }
  },

  async updateStudent(studentId, updates) {
    try {
      const docRef = doc(db, "students", studentId);
      await updateDoc(docRef, updates);
      return { id: studentId, ...updates };
    } catch (error) {
      console.error("Error updating student:", error);
      return null;
    }
  },

  async deleteStudent(studentId, classId) {
    try {
      await deleteDoc(doc(db, "students", studentId));

      // Update count
      if (classId) {
        const classRef = doc(db, "classes", classId);
        const classSnap = await getDoc(classRef);
        if (classSnap.exists()) {
          const count = classSnap.data().studentCount || 0;
          await updateDoc(classRef, { studentCount: Math.max(0, count - 1) });
        }
      }
      return true;
    } catch (error) {
      console.error("Error deleting student:", error);
      throw error;
    }
  },

  // ================= SUBMISSIONS =================
  async getSubmissions(classId) {
    try {
      const q = query(collection(db, "submissions"), where("classId", "==", classId));
      const querySnapshot = await getDocs(q);
      return querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
      console.error("Error getting submissions:", error);
      return [];
    }
  },

  subscribeToSubmissions(classId, callback) {
    const q = query(collection(db, "submissions"), where("classId", "==", classId));
    return onSnapshot(q, (querySnapshot) => {
      const submissions = [];
      querySnapshot.forEach((doc) => {
        submissions.push({ id: doc.id, ...doc.data() });
      });
      callback(submissions);
    });
  },

  async getStudentSubmissions(studentId) {
    try {
      const q = query(collection(db, "submissions"), where("studentId", "==", studentId));
      const querySnapshot = await getDocs(q);
      return querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
      console.error("Error getting student submissions:", error);
      return [];
    }
  },

  // ================= CLOUD STORAGE & COST-ZERO OPTIMIZATION =================
  async uploadSubmissionMedia(classId, studentId, fileData, fileName = 'submission-media', fileType = 'application/octet-stream') {
    try {
      // 1. If already an HTTP/HTTPS URL, no upload needed
      if (typeof fileData === 'string' && (fileData.startsWith('http://') || fileData.startsWith('https://'))) {
        return { downloadUrl: fileData, storagePath: null };
      }

      // 2. Check if it's a data URL or Blob/File
      const isDataUrl = typeof fileData === 'string' && fileData.startsWith('data:');
      const isBlob = typeof Blob !== 'undefined' && fileData instanceof Blob;
      if (!isDataUrl && !isBlob) {
        return { downloadUrl: fileData, storagePath: null };
      }

      if (!storage) {
        console.warn("Firebase storage is not initialized; using Firestore fallback");
        return { downloadUrl: null, storagePath: null, error: "No storage instance" };
      }

      // 3. Generate clean storage path in Firebase Cloud Storage
      const path = generateStoragePath(classId, studentId, fileName);
      const fileRef = storageRef(storage, path);

      const rawMime = fileType || (isDataUrl ? fileData.slice(5, fileData.indexOf(';')) : 'application/octet-stream');
      const cleanMime = rawMime.split(';')[0].trim() || 'application/octet-stream';

      if (isDataUrl) {
        // Robust base64 extraction that handles data URLs with parameter commas without corruption
        const base64Marker = ';base64,';
        const base64Index = fileData.indexOf(base64Marker);
        let base64Content = '';
        if (base64Index !== -1) {
          base64Content = fileData.slice(base64Index + base64Marker.length);
        } else {
          const commaIdx = fileData.indexOf(',');
          base64Content = fileData.slice(commaIdx + 1);
        }

        const binaryStr = atob(base64Content);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        const binaryBlob = new Blob([bytes], { type: cleanMime });

        await uploadBytes(fileRef, binaryBlob, {
          contentType: cleanMime
        });
      } else {
        await uploadBytes(fileRef, fileData, {
          contentType: cleanMime
        });
      }

      const downloadUrl = await getDownloadURL(fileRef);
      return { downloadUrl, storagePath: path };
    } catch (error) {
      console.warn("Cloud Storage upload failed or unconfigured, using Firestore fallback:", error?.message || error);
      return { downloadUrl: null, storagePath: null, error: error?.message || "Storage error" };
    }
  },

  async loadChunkedMedia(submissionId) {
    if (!submissionId) return null;
    try {
      const q = query(collection(db, "submissions", submissionId, "chunks"));
      const snap = await getDocs(q);
      if (snap.empty) return null;
      const chunks = [];
      snap.forEach(d => chunks.push(d.data()));
      chunks.sort((a, b) => a.index - b.index);
      return chunks.map(c => c.data).join('');
    } catch (e) {
      console.warn("Error loading chunked media:", e);
      return null;
    }
  },

  async createSubmission(studentId, classId, submissionData) {
    try {
      const normalizedCollabs = Array.isArray(submissionData.collaborators) ? submissionData.collaborators : [];
      const collaboratorIds = Array.from(new Set(
        normalizedCollabs
          .map(c => (typeof c === 'string' ? c : c?.id))
          .filter(id => Boolean(id) && id !== studentId)
      ));
      const allParticipants = [studentId, ...collaboratorIds].filter(Boolean);

      // Guard against duplicate submissions while any squad member already has a pending submission for this activity
      if (classId && submissionData.activityId) {
        const existingSnap = await getDocs(query(collection(db, "submissions"), where("classId", "==", classId)));
        const duplicatePending = existingSnap.docs.find(d => {
          const s = d.data();
          if (s.activityId !== submissionData.activityId) return false;
          if (Boolean(s.isBoss) !== Boolean(submissionData.isBoss)) return false;
          if (s.status !== 'pending') return false;
          return allParticipants.some(pid => isStudentInSubmission(s, pid));
        });
        if (duplicatePending) {
          const dupData = duplicatePending.data();
          throw new Error(
            `This activity has already been submitted by ${dupData.playerName || 'a teammate'} and is waiting for teacher review.`
          );
        }
      }

      let finalContent = submissionData.submissionContent || submissionData.content || '';
      let storagePath = submissionData.storagePath || null;
      let mediaUploaded = false;
      let isChunked = false;
      let chunkCount = 0;
      let pendingChunks = null;

      // Extract raw media payload if present (video, photo, or heavy file)
      const rawPayload = submissionData.fileData || finalContent;
      if (isMediaPayload(rawPayload)) {
        try {
          const uploadResult = await this.uploadSubmissionMedia(
            classId,
            studentId,
            rawPayload,
            submissionData.fileName || (submissionData.submissionType === 'video' ? 'video.webm' : 'media.jpg'),
            submissionData.fileType || (submissionData.submissionType === 'video' ? 'video/webm' : 'image/jpeg')
          );
          if (uploadResult && uploadResult.downloadUrl) {
            finalContent = uploadResult.downloadUrl;
            storagePath = uploadResult.storagePath;
            mediaUploaded = true;
          }
        } catch (storageErr) {
          console.warn("Could not offload media to Firebase Storage:", storageErr);
        }

        // If Cloud Storage is not available / provisioned, fall back to resilient Firestore storage
        if (!mediaUploaded) {
          // Firestore document limit is 1,048,576 bytes.
          // If under 700KB, store directly in Firestore document
          if (rawPayload.length <= 700 * 1024) {
            finalContent = rawPayload;
          } else {
            // If >= 700KB, chunk payload into 350KB pieces stored in subcollection
            const CHUNK_SIZE = 350 * 1024;
            const chunks = [];
            for (let i = 0; i < rawPayload.length; i += CHUNK_SIZE) {
              chunks.push(rawPayload.slice(i, i + CHUNK_SIZE));
            }
            isChunked = true;
            chunkCount = chunks.length;
            pendingChunks = chunks;
            finalContent = '[CHUNKED_MEDIA]';
          }
        }
      }

      const newSubmission = {
        studentId,
        classId,
        ...submissionData,
        collaborators: normalizedCollabs,
        collaboratorIds,
        submissionContent: finalContent,
        ...(storagePath ? { storagePath } : {}),
        mediaStoredInCloud: mediaUploaded,
        isChunked,
        chunkCount,
        submittedAt: new Date().toISOString(),
        status: 'pending',
        teacherFeedback: ''
      };

      // Strip bulky base64 fileData from the Firestore doc
      if (newSubmission.fileData) {
        delete newSubmission.fileData;
      }

      // 1. Add main submission document to Firestore
      const docRef = await addDoc(collection(db, "submissions"), newSubmission);

      // 2. If chunked, write chunks to subcollection
      if (isChunked && Array.isArray(pendingChunks)) {
        const chunksColl = collection(db, "submissions", docRef.id, "chunks");
        for (let i = 0; i < pendingChunks.length; i++) {
          await setDoc(doc(chunksColl, String(i)), {
            index: i,
            data: pendingChunks[i]
          });
        }
      }

      // Return with rawPayload as submissionContent for immediate local preview/rendering
      return {
        id: docRef.id,
        ...newSubmission,
        submissionContent: rawPayload || finalContent
      };
    } catch (error) {
      console.error("Error creating submission:", error);
      throw error;
    }
  },

  async deleteSubmission(submissionId) {
    try {
      const docRef = doc(db, "submissions", submissionId);
      const subSnap = await getDoc(docRef);
      if (subSnap.exists()) {
        const subData = subSnap.data();
        if (subData.storagePath && storage) {
          try {
            await deleteObject(storageRef(storage, subData.storagePath));
          } catch (storageErr) {
            console.warn("Could not delete file from Cloud Storage:", storageErr);
          }
        }
        if (subData.isChunked) {
          try {
            const chunksColl = collection(db, "submissions", submissionId, "chunks");
            const snap = await getDocs(chunksColl);
            for (const d of snap.docs) {
              await deleteDoc(d.ref).catch(() => {});
            }
          } catch (chunkErr) {
            console.warn("Could not delete chunk documents:", chunkErr);
          }
        }
        await deleteDoc(docRef);
      }
      return { success: true };
    } catch (error) {
      console.error("Error deleting submission:", error);
      throw error;
    }
  },

  async pruneOldSubmissionsMedia(classId, daysOld = DEFAULT_PRUNE_AGE_DAYS) {
    try {
      const q = query(
        collection(db, "submissions"),
        where("classId", "==", classId),
        where("status", "==", "approved")
      );
      const querySnapshot = await getDocs(q);
      const cutoffMs = Date.now() - (daysOld * 24 * 60 * 60 * 1000);
      let prunedCount = 0;
      let freedBytesEstimated = 0;

      for (const docSnap of querySnapshot.docs) {
        const sub = { id: docSnap.id, ...docSnap.data() };
        if (!shouldPruneSubmission(sub, cutoffMs)) continue;

        if (sub.storagePath && storage) {
          try {
            await deleteObject(storageRef(storage, sub.storagePath));
            freedBytesEstimated += 2.5 * 1024 * 1024;
          } catch (storageErr) {
            console.warn(`Could not delete storage file ${sub.storagePath}:`, storageErr);
          }
        } else if (sub.isChunked) {
          try {
            const chunksColl = collection(db, "submissions", docSnap.id, "chunks");
            const snap = await getDocs(chunksColl);
            for (const d of snap.docs) {
              await deleteDoc(d.ref).catch(() => {});
            }
            freedBytesEstimated += (sub.chunkCount || 2) * 350 * 1024;
          } catch (chunkErr) {
            console.warn("Could not delete chunk documents for pruned submission:", chunkErr);
          }
        } else if (typeof sub.submissionContent === 'string' && sub.submissionContent.startsWith('data:')) {
          freedBytesEstimated += sub.submissionContent.length;
        }

        await updateDoc(doc(db, "submissions", docSnap.id), {
          submissionContent: '[Archived: Media pruned to maintain free tier quota. Student XP, coins, and grades remain intact.]',
          mediaPruned: true,
          prunedAt: new Date().toISOString(),
          storagePath: null,
          isChunked: false,
          chunkCount: 0
        });
        prunedCount++;
      }

      return {
        success: true,
        prunedCount,
        freedBytesEstimated,
        freedMb: (freedBytesEstimated / (1024 * 1024)).toFixed(1)
      };
    } catch (error) {
      console.error("Error pruning old media submissions:", error);
      throw error;
    }
  },

  async getClassStorageEstimate(classId) {
    try {
      const q = query(collection(db, "submissions"), where("classId", "==", classId));
      const querySnapshot = await getDocs(q);
      const subs = querySnapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      return calculateClassStorageUsage(subs);
    } catch (error) {
      console.error("Error getting class storage estimate:", error);
      return calculateClassStorageUsage([]);
    }
  },

  async reviewSubmission(submissionId, status, feedback) {
    try {
      const docRef = doc(db, "submissions", submissionId);
      const subSnap = await getDoc(docRef);
      if (!subSnap.exists()) {
        throw new Error("Submission not found");
      }
      const subData = subSnap.data();
      const prevStatus = subData.status || 'pending';
      const xpEarned = Number(subData.xp) || (subData.isBoss ? 300 : 100);

      const subUpdates = {
        status,
        teacherFeedback: feedback !== undefined ? feedback : (subData.teacherFeedback || ''),
        reviewedAt: new Date().toISOString()
      };

      // Synchronize student's XP, completedActivities, level, coins, guild XP directly in Firestore
      let resolvedStudentRef = subData.studentId ? doc(db, "students", subData.studentId) : null;
      let studentSnap = resolvedStudentRef ? await getDoc(resolvedStudentRef) : null;

      // Fallback lookup by playerName within class if studentId doc wasn't found
      if ((!studentSnap || !studentSnap.exists()) && subData.classId && subData.playerName) {
        try {
          const fallbackQ = query(collection(db, "students"), where("classId", "==", subData.classId));
          const fallbackSnap = await getDocs(fallbackQ);
          const normalizedTarget = subData.playerName.trim().toLowerCase();
          const matchedDoc = fallbackSnap.docs.find(
            d => (d.data().name || '').trim().toLowerCase() === normalizedTarget
          );
          if (matchedDoc) {
            resolvedStudentRef = doc(db, "students", matchedDoc.id);
            studentSnap = matchedDoc;
          }
        } catch (lookupErr) {
          console.warn("Fallback student lookup failed in reviewSubmission:", lookupErr);
        }
      }

      if (resolvedStudentRef && studentSnap && studentSnap.exists()) {
        try {
          const studentData = studentSnap.data();
          const currentXp = Number(studentData.xp) || 0;
          const currentCoins = (studentData.coins !== undefined && studentData.coins !== null) ? Number(studentData.coins) : 100;
          const currentGuildXp = Number(studentData.guildXpContributed) || 0;
          const completed = Array.isArray(studentData.completedActivities)
            ? [...studentData.completedActivities]
            : [];
          const completedBosses = Array.isArray(studentData.completedBossChallenges)
            ? [...studentData.completedBossChallenges]
            : [];
          const totalCompleted = Number(studentData.totalActivitiesCompleted) || completed.length;

          if (status === 'approved' && prevStatus !== 'approved') {
            // APPROVED: Award XP (including active double XP token), level-up coins, and mark completed
            let effectiveXpEarned = xpEarned;
            const hasDoubleXp = Boolean(studentData.doubleXpActive);
            if (hasDoubleXp) {
              effectiveXpEarned *= 2;
              subUpdates.doubleXpApplied = true;
            }

            const newXp = currentXp + effectiveXpEarned;
            const { bonusCoins } = calculateLevelAndBonusCoins(currentXp, newXp);
            const newCoins = currentCoins + bonusCoins;
            const newGuildXp = studentData.guild ? (currentGuildXp + effectiveXpEarned) : currentGuildXp;
            const newTotalCompleted = totalCompleted + 1;
            const earnedMysteryBox = newTotalCompleted % 3 === 0;
            const currentPendingBoxes = Number(studentData.pendingMysteryBoxes) || 0;
            const newPendingBoxes = earnedMysteryBox ? currentPendingBoxes + 1 : currentPendingBoxes;

            const studentUpdates = {
              xp: newXp,
              coins: newCoins,
              guildXpContributed: newGuildXp,
              totalActivitiesCompleted: newTotalCompleted,
              pendingMysteryBoxes: newPendingBoxes
            };

            if (hasDoubleXp) {
              studentUpdates.doubleXpActive = false;
            }

            if (subData.isBoss) {
              if (subData.activityId && !completedBosses.includes(subData.activityId)) {
                studentUpdates.completedBossChallenges = arrayUnion(subData.activityId);
              }
            } else {
              if (subData.activityId && !completed.includes(subData.activityId)) {
                studentUpdates.completedActivities = arrayUnion(subData.activityId);
              }
            }

            await updateDoc(resolvedStudentRef, studentUpdates);
            subUpdates.xpAwarded = effectiveXpEarned;
            subUpdates.xpSyncFailed = false;

            // 🤝 CO-OP / SQUAD SUBMISSIONS: Award XP & completion to tagged teammates
            const collabTargets = Array.isArray(subData.collaborators) && subData.collaborators.length > 0
              ? subData.collaborators
              : (Array.isArray(subData.collaboratorIds) ? subData.collaboratorIds.map(id => ({ id })) : []);
            if (collabTargets.length > 0 && !subData.isCoOpCopy) {
              for (const collab of collabTargets) {
                const collabId = typeof collab === 'string' ? collab : collab?.id;
                if (!collabId || collabId === subData.studentId) continue;
                try {
                  const collabRef = doc(db, "students", collabId);
                  const collabSnap = await getDoc(collabRef);
                  if (!collabSnap.exists()) continue;
                  const collabData = collabSnap.data();

                  // Check if a co-op submission copy already exists for this teammate
                  const existingCoOpQuery = query(
                    collection(db, "submissions"),
                    where("parentSubmissionId", "==", submissionId),
                    where("studentId", "==", collabId)
                  );
                  const existingCoOpSnap = await getDocs(existingCoOpQuery);
                  if (!existingCoOpSnap.empty) continue;

                  const cXp = Number(collabData.xp) || 0;
                  const cCoins = (collabData.coins !== undefined && collabData.coins !== null) ? Number(collabData.coins) : 100;
                  const cGuildXp = Number(collabData.guildXpContributed) || 0;
                  const cCompleted = Array.isArray(collabData.completedActivities) ? [...collabData.completedActivities] : [];
                  const cBosses = Array.isArray(collabData.completedBossChallenges) ? [...collabData.completedBossChallenges] : [];
                  const cTotal = Number(collabData.totalActivitiesCompleted) || cCompleted.length;

                  const newCXp = cXp + xpEarned;
                  const { bonusCoins: cBonusCoins } = calculateLevelAndBonusCoins(cXp, newCXp);
                  const newCCoins = cCoins + cBonusCoins;
                  const newCGuildXp = collabData.guild ? (cGuildXp + xpEarned) : cGuildXp;
                  const newCTotal = cTotal + 1;
                  const cPendingBoxes = Number(collabData.pendingMysteryBoxes) || 0;
                  const newCPendingBoxes = (newCTotal % 3 === 0) ? cPendingBoxes + 1 : cPendingBoxes;

                  const collabUpdates = {
                    xp: newCXp,
                    coins: newCCoins,
                    guildXpContributed: newCGuildXp,
                    totalActivitiesCompleted: newCTotal,
                    pendingMysteryBoxes: newCPendingBoxes
                  };

                  if (subData.isBoss) {
                    if (subData.activityId && !cBosses.includes(subData.activityId)) {
                      collabUpdates.completedBossChallenges = arrayUnion(subData.activityId);
                    }
                  } else {
                    if (subData.activityId && !cCompleted.includes(subData.activityId)) {
                      collabUpdates.completedActivities = arrayUnion(subData.activityId);
                    }
                  }

                  await updateDoc(collabRef, collabUpdates);

                  // Create an approved submission record for the teammate so XP reconciliation preserves it
                  await addDoc(collection(db, "submissions"), {
                    ...subData,
                    studentId: collabId,
                    playerName: collabData.name || collabData.displayName || collab.name || 'Teammate',
                    playerAvatar: collabData.avatar || '🧙',
                    guild: collabData.guild || null,
                    status: 'approved',
                    xpAwarded: xpEarned,
                    xpSyncFailed: false,
                    isCoOpCopy: true,
                    parentSubmissionId: submissionId,
                    coOpLeaderName: subData.playerName || 'Teammate',
                    teacherFeedback: feedback
                      ? `[Co-Op with ${subData.playerName}] ${feedback}`
                      : `Approved Co-Op Mission with ${subData.playerName}!`,
                    reviewedAt: new Date().toISOString()
                  });
                } catch (collabErr) {
                  console.warn("Could not award Co-Op XP to collaborator:", collabId, collabErr);
                }
              }
            }
          } else if (status !== 'approved' && prevStatus === 'approved') {
            // REJECTED OR REVOKED: Deduct previously awarded XP and rewards
            const xpToDeduct = Number(subData.xpAwarded) || xpEarned;
            const newXp = Math.max(0, currentXp - xpToDeduct);
            const newGuildXp = Math.max(0, currentGuildXp - xpToDeduct);
            const newTotalCompleted = Math.max(0, totalCompleted - 1);

            const studentUpdates = {
              xp: newXp,
              guildXpContributed: newGuildXp,
              totalActivitiesCompleted: newTotalCompleted
            };

            if (subData.isBoss) {
              if (subData.activityId) {
                studentUpdates.completedBossChallenges = arrayRemove(subData.activityId);
              }
            } else {
              if (subData.activityId) {
                studentUpdates.completedActivities = arrayRemove(subData.activityId);
              }
            }

            await updateDoc(resolvedStudentRef, studentUpdates);
            subUpdates.xpAwarded = 0;
            subUpdates.xpSyncFailed = false;
          }
        } catch (syncErr) {
          console.warn("Could not sync student XP & completedActivities in reviewSubmission:", syncErr);
          if (status === 'approved' && prevStatus !== 'approved') {
            subUpdates.xpAwarded = 0;
            subUpdates.xpSyncFailed = true;
          }
        }
      } else if (status === 'approved' && prevStatus !== 'approved') {
        subUpdates.xpAwarded = 0;
        subUpdates.xpSyncFailed = true;
      }

      await updateDoc(docRef, subUpdates);
      return { id: submissionId, ...subData, ...subUpdates };
    } catch (error) {
      console.error("Error reviewing submission:", error);
      throw error;
    }
  },

  // ================= SUBMISSION XP RECONCILIATION =================
  async syncStudentSubmissions(studentId) {
    try {
      const studentRef = doc(db, "students", studentId);
      const studentSnap = await getDoc(studentRef);
      if (!studentSnap.exists()) throw new Error("Student not found");
      const studentData = studentSnap.data();

      // Query submissions for this student
      const q = query(collection(db, "submissions"), where("studentId", "==", studentId));
      const subsSnap = await getDocs(q);
      const subs = [];
      subsSnap.forEach(d => subs.push({ id: d.id, ...d.data() }));

      // Also include any matched by playerName in the same class
      if (studentData.classId && studentData.name) {
        const qClass = query(collection(db, "submissions"), where("classId", "==", studentData.classId));
        const classSubsSnap = await getDocs(qClass);
        classSubsSnap.forEach(d => {
          const data = d.data();
          if (
            !subs.some(s => s.id === d.id) &&
            data.playerName &&
            data.playerName.trim().toLowerCase() === studentData.name.trim().toLowerCase()
          ) {
            subs.push({ id: d.id, ...data });
          }
        });
      }

      const approvedSubs = subs.filter(s => s.status === 'approved');
      const approvedXpTotal = approvedSubs.reduce(
        (sum, s) => sum + (Number(s.xpAwarded) || Number(s.xp) || (s.isBoss ? 300 : 100)),
        0
      );
      const unsyncedSubs = approvedSubs.filter(s => s.xpSyncFailed === true);
      const unsyncedXp = unsyncedSubs.reduce(
        (sum, s) => sum + (Number(s.xp) || (s.isBoss ? 300 : 100)),
        0
      );

      // Respect teacher/weekly activity reset when rebuilding active completedActivities
      const approvedActivityIds = approvedSubs
        .filter(s => !s.isBoss && s.activityId && isSubmissionAfterReset(s, studentData.lastActivityReset))
        .map(s => s.activityId);
      const approvedBossIds = approvedSubs.filter(s => s.isBoss && s.activityId).map(s => s.activityId);

      const currentCompleted = Array.isArray(studentData.completedActivities) ? studentData.completedActivities : [];
      const currentCompletedBosses = Array.isArray(studentData.completedBossChallenges) ? studentData.completedBossChallenges : [];
      const mergedCompleted = Array.from(new Set([...currentCompleted, ...approvedActivityIds]));
      const mergedBosses = Array.from(new Set([...currentCompletedBosses, ...approvedBossIds]));

      const currentXp = Number(studentData.xp) || 0;
      const targetXp = Math.max(approvedXpTotal, currentXp + unsyncedXp);
      const updates = {};
      let updated = false;

      if (currentXp < targetXp) {
        updates.xp = targetXp;
        const { bonusCoins } = calculateLevelAndBonusCoins(currentXp, targetXp);
        if (bonusCoins > 0) {
          const baseCoins = (studentData.coins !== undefined && studentData.coins !== null) ? Number(studentData.coins) : 100;
          updates.coins = baseCoins + bonusCoins;
        }
        if (studentData.guild) {
          updates.guildXpContributed = Math.max(Number(studentData.guildXpContributed) || 0, targetXp);
        }
        updated = true;
      }

      if (mergedCompleted.length !== currentCompleted.length) {
        updates.completedActivities = mergedCompleted;
        updated = true;
      }

      if (mergedBosses.length !== currentCompletedBosses.length) {
        updates.completedBossChallenges = mergedBosses;
        updated = true;
      }

      const expectedTotalCompleted = Math.max(
        Number(studentData.totalActivitiesCompleted) || 0,
        approvedSubs.length,
        mergedCompleted.length
      );
      if ((Number(studentData.totalActivitiesCompleted) || 0) < expectedTotalCompleted) {
        updates.totalActivitiesCompleted = expectedTotalCompleted;
        updated = true;
      }

      if (updated) {
        await updateDoc(studentRef, updates);
      }

      for (const unsynced of unsyncedSubs) {
        try {
          const awardedVal = Number(unsynced.xp) || (unsynced.isBoss ? 300 : 100);
          await updateDoc(doc(db, "submissions", unsynced.id), {
            xpAwarded: awardedVal,
            xpSyncFailed: false
          });
        } catch (subFixErr) {
          console.warn("Could not clear xpSyncFailed on submission:", unsynced.id, subFixErr);
        }
      }

      return {
        studentId,
        updated,
        oldXp: currentXp,
        newXp: updates.xp !== undefined ? updates.xp : currentXp,
        approvedCount: approvedSubs.length,
        talliedXp: approvedXpTotal
      };
    } catch (error) {
      console.error("Error syncing student submissions:", error);
      throw error;
    }
  },

  async reconcileClassSubmissions(classId) {
    try {
      if (!classId) return { updatedCount: 0, details: [] };

      const [students, submissions] = await Promise.all([
        this.getStudents(classId),
        this.getSubmissions(classId)
      ]);

      if (!students || students.length === 0) {
        return { updatedCount: 0, details: [] };
      }

      let updatedCount = 0;
      const details = [];

      for (const student of students) {
        const stSubs = submissions.filter(s =>
          s.studentId === student.id ||
          (student.name && s.playerName && s.playerName.trim().toLowerCase() === student.name.trim().toLowerCase())
        );

        const approvedSubs = stSubs.filter(s => s.status === 'approved');
        const approvedXpTotal = approvedSubs.reduce(
          (sum, s) => sum + (Number(s.xpAwarded) || Number(s.xp) || (s.isBoss ? 300 : 100)),
          0
        );
        const unsyncedSubs = approvedSubs.filter(s => s.xpSyncFailed === true);
        const unsyncedXp = unsyncedSubs.reduce(
          (sum, s) => sum + (Number(s.xp) || (s.isBoss ? 300 : 100)),
          0
        );

        // Respect teacher/weekly activity reset when rebuilding active completedActivities
        const approvedActivityIds = approvedSubs
          .filter(s => !s.isBoss && s.activityId && isSubmissionAfterReset(s, student.lastActivityReset))
          .map(s => s.activityId);
        const approvedBossIds = approvedSubs.filter(s => s.isBoss && s.activityId).map(s => s.activityId);

        const currentCompleted = Array.isArray(student.completedActivities) ? student.completedActivities : [];
        const currentCompletedBosses = Array.isArray(student.completedBossChallenges) ? student.completedBossChallenges : [];
        const mergedCompleted = Array.from(new Set([...currentCompleted, ...approvedActivityIds]));
        const mergedBosses = Array.from(new Set([...currentCompletedBosses, ...approvedBossIds]));

        const currentXp = Number(student.xp) || 0;
        const targetXp = Math.max(approvedXpTotal, currentXp + unsyncedXp);
        let needsUpdate = false;
        const updates = {};

        if (currentXp < targetXp) {
          updates.xp = targetXp;
          const { bonusCoins } = calculateLevelAndBonusCoins(currentXp, targetXp);
          if (bonusCoins > 0) {
            const baseCoins = (student.coins !== undefined && student.coins !== null) ? Number(student.coins) : 100;
            updates.coins = baseCoins + bonusCoins;
          }
          if (student.guild) {
            updates.guildXpContributed = Math.max(Number(student.guildXpContributed) || 0, targetXp);
          }
          needsUpdate = true;
        }

        if (mergedCompleted.length !== currentCompleted.length) {
          updates.completedActivities = mergedCompleted;
          needsUpdate = true;
        }

        if (mergedBosses.length !== currentCompletedBosses.length) {
          updates.completedBossChallenges = mergedBosses;
          needsUpdate = true;
        }

        const expectedTotalCompleted = Math.max(
          Number(student.totalActivitiesCompleted) || 0,
          approvedSubs.length,
          mergedCompleted.length
        );
        if ((Number(student.totalActivitiesCompleted) || 0) < expectedTotalCompleted) {
          updates.totalActivitiesCompleted = expectedTotalCompleted;
          needsUpdate = true;
        }

        if (needsUpdate) {
          const studentRef = doc(db, "students", student.id);
          await updateDoc(studentRef, updates);
          updatedCount++;
          details.push({
            studentId: student.id,
            name: student.name,
            oldXp: currentXp,
            newXp: updates.xp !== undefined ? updates.xp : currentXp,
            approvedSubsCount: approvedSubs.length,
            talliedXp: approvedXpTotal
          });
        }

        for (const unsynced of unsyncedSubs) {
          try {
            const awardedVal = Number(unsynced.xp) || (unsynced.isBoss ? 300 : 100);
            await updateDoc(doc(db, "submissions", unsynced.id), {
              xpAwarded: awardedVal,
              xpSyncFailed: false
            });
          } catch (subFixErr) {
            console.warn("Could not clear xpSyncFailed on submission:", unsynced.id, subFixErr);
          }
        }
      }

      return { totalStudents: students.length, updatedCount, details };
    } catch (error) {
      console.error("Error reconciling class submissions:", error);
      throw error;
    }
  },


  // ================= ACTIVITY RESET =================
  async resetStudentActivities(studentId) {
    try {
      const docRef = doc(db, "students", studentId);
      await updateDoc(docRef, {
        completedActivities: [],
        lastActivityReset: new Date().toISOString()
      });
      return true;
    } catch (error) {
      console.error("Error resetting student activities:", error);
      throw error;
    }
  },

  async resetClassActivities(classId) {
    try {
      const q = query(collection(db, "students"), where("classId", "==", classId));
      const querySnapshot = await getDocs(q);
      const updates = [];
      querySnapshot.forEach((studentDoc) => {
        updates.push(updateDoc(doc(db, "students", studentDoc.id), {
          completedActivities: [],
          lastActivityReset: new Date().toISOString()
        }));
      });
      await Promise.all(updates);
      return querySnapshot.size;
    } catch (error) {
      console.error("Error resetting class activities:", error);
      throw error;
    }
  },

  // ================= CO-TEACHER MANAGEMENT =================
  async addCoTeacher(classId, email) {
    try {
      // Look up teacher by email
      const q = query(collection(db, "teachers"), where("email", "==", email));
      const snapshot = await getDocs(q);

      if (snapshot.empty) {
        throw new Error("No teacher found with that email. They must create an account first.");
      }

      const coTeacherDoc = snapshot.docs[0];
      const coTeacherId = coTeacherDoc.id;

      // Get the class to check ownership and existing co-teachers
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (!classSnap.exists()) throw new Error("Class not found");

      const classData = classSnap.data();

      if (classData.teacherId === coTeacherId) {
        throw new Error("That teacher already owns this class.");
      }

      const existing = classData.coTeacherIds || [];
      if (existing.includes(coTeacherId)) {
        throw new Error("That teacher is already a co-teacher for this class.");
      }

      await updateDoc(classRef, {
        coTeacherIds: [...existing, coTeacherId]
      });

      return { id: coTeacherDoc.id, name: coTeacherDoc.data().name, email: coTeacherDoc.data().email };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async removeCoTeacher(classId, coTeacherId) {
    try {
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (!classSnap.exists()) throw new Error("Class not found");

      const classData = classSnap.data();
      const updated = (classData.coTeacherIds || []).filter(id => id !== coTeacherId);

      await updateDoc(classRef, { coTeacherIds: updated });
      return true;
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async getCoTeachers(classId) {
    try {
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (!classSnap.exists()) return [];

      const coTeacherIds = classSnap.data().coTeacherIds || [];
      const coTeachers = [];

      for (const id of coTeacherIds) {
        const teacherSnap = await getDoc(doc(db, "teachers", id));
        if (teacherSnap.exists()) {
          coTeachers.push({ id: teacherSnap.id, ...teacherSnap.data() });
        }
      }

      return coTeachers;
    } catch (error) {
      console.error("Error getting co-teachers:", error);
      return [];
    }
  },

  // ================= STUDENT SELF-SIGNUP =================
  async studentSelfSignup(classId, name, password) {
    // Same as createStudent but intended for the student-facing signup flow
    return this.createStudent(classId, name, password);
  },

  // ================= LEADERBOARD =================
  async getClassLeaderboard(classId) {
    try {
      const students = await this.getStudents(classId);
      return students
        .map(s => ({
          id: s.id,
          name: s.name,
          xp: s.xp || 0,
          avatar: s.avatar || { color: 'default', hat: 'none', accessory: 'none', face: 'happy' },
          unlockedAchievements: s.unlockedAchievements || [],
          guild: s.guild || null,
          guildXpContributed: s.guildXpContributed || 0,
          totalActivitiesCompleted: s.totalActivitiesCompleted || 0,
          currentStreak: s.currentStreak || 0,
        }))
        .sort((a, b) => b.xp - a.xp);
    } catch (error) {
      console.error("Error getting leaderboard:", error);
      return [];
    }
  },

  // ================= STUDENT SPOTLIGHT =================
  async setStudentSpotlight(classId, spotlightData) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { spotlight: spotlightData });
      return true;
    } catch (error) {
      console.error("Error setting spotlight:", error);
      throw error;
    }
  },

  async clearStudentSpotlight(classId) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { spotlight: null });
      return true;
    } catch (error) {
      console.error("Error clearing spotlight:", error);
      throw error;
    }
  },

  // ================= GUILD SYSTEM 2.0 =================
  async getGuildLeaderboard(classId) {
    try {
      const classDoc = await this.getClass(classId);
      const activeGuilds = classDoc?.guilds && classDoc.guilds.length > 0 ? classDoc.guilds : GUILDS;
      const students = await this.getStudents(classId);
      const guildStats = {};

      // Initialize all active guilds (supports up to 15 customizable guilds)
      activeGuilds.forEach(g => {
        guildStats[g.id] = {
          id: g.id,
          name: g.name,
          color: g.color,
          borderColor: g.borderColor || 'border-slate-500',
          gradient: g.gradient || 'from-slate-600 to-slate-700',
          emoji: g.emoji,
          motto: g.motto || '',
          botPictureUrl: g.botPictureUrl || '',
          totalXp: 0,
          memberCount: 0,
          members: [],
          levelInfo: getGuildLevelInfo(0),
          challenges: GUILD_CHALLENGES.map(ch => ({
            ...ch,
            current: 0,
            percent: 0,
            completed: false
          })),
          mvps: {
            champion: null,
            flamekeeper: null,
            collabHero: null
          }
        };
      });

      // Distribute students to guilds and compute statistics
      students.forEach(s => {
        if (s.guild && guildStats[s.guild]) {
          const g = guildStats[s.guild];
          const contributedXp = s.guildXpContributed || 0;
          g.totalXp += contributedXp;
          g.memberCount += 1;

          const memberObj = {
            id: s.id,
            name: s.name,
            xp: contributedXp,
            totalXp: s.xp || 0,
            coins: s.coins || 0,
            currentStreak: s.currentStreak || 0,
            completedActivities: s.completedActivities || [],
            completedBossChallenges: s.completedBossChallenges || [],
            collaborationCount: s.collaborationCount || 0,
            claimedGuildChallenges: s.claimedGuildChallenges || [],
            unlockedAchievements: s.unlockedAchievements || [],
            avatar: s.avatar || { color: 'default', hat: 'none', accessory: 'none', face: 'happy' },
          };
          g.members.push(memberObj);
        }
      });

      // Compute level info, MVPs, and live guild challenge progress for each guild
      Object.keys(guildStats).forEach(guildId => {
        const g = guildStats[guildId];
        g.levelInfo = getGuildLevelInfo(g.totalXp);

        // Sort members by contributed XP descending
        g.members.sort((a, b) => (b.xp || 0) - (a.xp || 0));

        if (g.members.length > 0) {
          // Champion (highest contributed XP)
          g.mvps.champion = g.members[0];

          // Flamekeeper (highest streak)
          const sortedByStreak = [...g.members].sort((a, b) => (b.currentStreak || 0) - (a.currentStreak || 0));
          if (sortedByStreak[0]?.currentStreak > 0) {
            g.mvps.flamekeeper = sortedByStreak[0];
          }

          // Collaboration Hero
          const sortedByCollab = [...g.members].sort((a, b) => (b.collaborationCount || 0) - (a.collaborationCount || 0));
          if (sortedByCollab[0]?.collaborationCount > 0) {
            g.mvps.collabHero = sortedByCollab[0];
          }
        }

        // Compute live challenge progress across all guild members
        g.challenges = GUILD_CHALLENGES.map(ch => {
          let currentVal = 0;
          if (ch.type === 'activities') {
            currentVal = g.members.reduce((acc, m) => acc + (m.completedActivities?.length || 0), 0);
          } else if (ch.type === 'streakers') {
            currentVal = g.members.filter(m => (m.currentStreak || 0) >= 3).length;
          } else if (ch.type === 'paths') {
            // Count distinct learning paths with completed activities (at least 2 per path for Path Masters)
            currentVal = calculatePathMastersProgress(g.members, DEFAULT_PATHS, 2);
          } else if (ch.type === 'bosses') {
            currentVal = g.members.reduce((acc, m) => acc + (m.completedBossChallenges?.length || 0), 0);
          } else if (ch.type === 'collab') {
            currentVal = g.members.reduce((acc, m) => acc + (m.collaborationCount || 0), 0);
          }

          const target = ch.target || 1;
          const percent = Math.min(100, Math.round((currentVal / target) * 100));
          const completed = currentVal >= target;

          return {
            ...ch,
            current: currentVal,
            percent,
            completed
          };
        });
      });

      return guildStats;
    } catch (error) {
      console.error("Error getting guild leaderboard:", error);
      return {};
    }
  },

  // ================= SEND GUILD CHEER / HIGH FIVE =================
  async sendGuildCheer(classId, senderId, senderName, receiverId, receiverName, guildId) {
    try {
      if (!classId || !senderId || !receiverId) throw new Error('Invalid cheer parameters');
      if (senderId === receiverId) throw new Error('Cannot high-five yourself.');

      // Check class settings for limit (daily, weekly, disabled)
      let limit = 'daily';
      try {
        const classRef = doc(db, "classes", classId);
        const classDoc = await getDoc(classRef);
        if (classDoc.exists()) {
          limit = classDoc.data().highFiveLimit || 'daily';
        }
      } catch (err) {
        console.warn("Could not fetch class high-five limit, defaulting to daily:", err);
      }

      if (limit === 'disabled') {
        throw new Error('Guild high-fives are currently disabled by your teacher.');
      }

      const senderRef = doc(db, "students", senderId);
      const receiverRef = doc(db, "students", receiverId);

      const [senderDoc, receiverDoc] = await Promise.all([
        getDoc(senderRef),
        getDoc(receiverRef)
      ]);

      if (!senderDoc.exists()) throw new Error('Sender student profile not found');
      const sData = senderDoc.data();
      const highFivesSent = sData.highFivesSent || {};
      const lastSentIso = highFivesSent[receiverId];

      const cooldown = getHighFiveCooldownStatus(lastSentIso, limit);
      if (!cooldown.canCheer) {
        throw new Error(
          cooldown.reason
            ? `High-five cooldown active: ${cooldown.reason}.`
            : `You have already high-fived ${receiverName || 'this teammate'} ${limit === 'weekly' ? 'this week' : 'today'}.`
        );
      }

      const nowIso = new Date().toISOString();
      const updatedHighFivesSent = {
        ...highFivesSent,
        [receiverId]: nowIso
      };

      // 1. Grant sender +10 XP and update highFivesSent cooldown map
      await updateDoc(senderRef, {
        xp: (sData.xp || 0) + 10,
        guildXpContributed: (sData.guildXpContributed || 0) + 10,
        highFivesSent: updatedHighFivesSent,
        lastHighFiveAt: nowIso
      });

      // Grant receiver +15 XP
      if (receiverDoc.exists()) {
        const rData = receiverDoc.data();
        await updateDoc(receiverRef, {
          xp: (rData.xp || 0) + 15,
          guildXpContributed: (rData.guildXpContributed || 0) + 15,
          lastHighFiveReceivedAt: nowIso
        });
      }

      // 2. Update Guild Hall spirit flame and cheer log
      if (guildId) {
        const hall = await this.getGuildHall(classId, guildId);
        const cheers = (hall.spiritFlame || 0) + 1;
        const recentCheers = [
          {
            senderName,
            receiverName,
            timestamp: nowIso
          },
          ...(hall.recentCheers || []).slice(0, 9)
        ];

        await this.updateGuildHall(classId, guildId, {
          spiritFlame: cheers,
          recentCheers
        });
      }

      return { success: true, senderXpEarned: 10, receiverXpEarned: 15, nowIso };
    } catch (error) {
      console.error("Error sending guild cheer:", error);
      throw error;
    }
  },

  // ================= CLAIM GUILD CHALLENGE REWARD =================
  async claimGuildChallengeReward(classId, studentId, guildId, challengeId, rewardXp, rewardCoins) {
    try {
      const studentRef = doc(db, "students", studentId);
      const studentDoc = await getDoc(studentRef);
      if (!studentDoc.exists()) throw new Error('Student not found');

      const sData = studentDoc.data();
      const claimed = Array.isArray(sData.claimedGuildChallenges) ? sData.claimedGuildChallenges : [];
      if (claimed.includes(challengeId)) {
        return { alreadyClaimed: true, claimedGuildChallenges: claimed };
      }

      const numRewardXp = typeof rewardXp === 'number' ? rewardXp : (Number(rewardXp) || 100);
      const numRewardCoins = typeof rewardCoins === 'number' ? rewardCoins : (Number(rewardCoins) || 50);
      const updatedClaimed = Array.from(new Set([...claimed, challengeId]));

      const updates = {
        xp: (sData.xp || 0) + numRewardXp,
        coins: (sData.coins || 0) + numRewardCoins,
        guildXpContributed: (sData.guildXpContributed || 0) + (sData.guild || guildId ? numRewardXp : 0),
        claimedGuildChallenges: updatedClaimed
      };

      await updateDoc(studentRef, updates);
      return {
        success: true,
        rewardXp: numRewardXp,
        rewardCoins: numRewardCoins,
        xp: updates.xp,
        coins: updates.coins,
        guildXpContributed: updates.guildXpContributed,
        claimedGuildChallenges: updatedClaimed
      };
    } catch (error) {
      console.error("Error claiming guild reward:", error);
      throw error;
    }
  },

  // ================= ASSIGN STUDENT GUILD (TEACHER) =================
  async assignStudentGuild(studentId, guildId) {
    try {
      const docRef = doc(db, "students", studentId);
      await updateDoc(docRef, { guild: guildId || null });
      return true;
    } catch (error) {
      console.error("Error assigning student guild:", error);
      throw error;
    }
  },

  // ================= AUTO-BALANCE GUILDS (TEACHER) =================
  async autoBalanceGuilds(classId, mode = 'unassigned') {
    try {
      const classDoc = await this.getClass(classId);
      const activeGuilds = classDoc?.guilds && classDoc.guilds.length > 0 ? classDoc.guilds : GUILDS;
      const students = await this.getStudents(classId);
      if (!students || students.length === 0) return { updatedCount: 0 };

      const targetStudents = mode === 'all'
        ? [...students]
        : students.filter(s => !s.guild);

      if (targetStudents.length === 0) return { updatedCount: 0 };

      // Shuffle students randomly for fair distribution
      for (let i = targetStudents.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [targetStudents[i], targetStudents[j]] = [targetStudents[j], targetStudents[i]];
      }

      // Count current members per guild if balancing unassigned
      const guildCounts = {};
      activeGuilds.forEach(g => {
        guildCounts[g.id] = mode === 'all' ? 0 : students.filter(s => s.guild === g.id).length;
      });

      let updatedCount = 0;
      for (const student of targetStudents) {
        // Find guild with smallest count
        const targetGuild = Object.keys(guildCounts).reduce((minId, currentId) => {
          return guildCounts[currentId] < guildCounts[minId] ? currentId : minId;
        }, activeGuilds[0].id);

        guildCounts[targetGuild]++;
        await updateDoc(doc(db, "students", student.id), { guild: targetGuild });
        updatedCount++;
      }

      return { updatedCount };
    } catch (error) {
      console.error("Error auto-balancing guilds:", error);
      throw error;
    }
  },

  // ================= GUILD REWARDS (TEACHER) =================
  async rewardGuild(classId, guildId, rewardType, rewardValue, rewardMode = 'grant') {
    try {
      const students = await this.getStudents(classId);
      const guildMembers = students.filter(s => s.guild === guildId);
      if (guildMembers.length === 0) throw new Error('No members in this guild');

      for (const student of guildMembers) {
        const updates = {};
        if (rewardType === 'xp') {
          updates.xp = Math.max(0, (student.xp || 0) + rewardValue);
          updates.guildXpContributed = Math.max(0, (student.guildXpContributed || 0) + rewardValue);
        } else if (rewardType === 'coins') {
          updates.coins = Math.max(0, (student.coins || 0) + rewardValue);
        } else if (rewardType === 'achievement') {
          const current = student.unlockedAchievements || [];
          if (rewardMode === 'deduct') {
            updates.unlockedAchievements = current.filter(a => a !== rewardValue);
          } else {
            if (!current.includes(rewardValue)) {
              updates.unlockedAchievements = [...current, rewardValue];
            }
          }
        }
        if (Object.keys(updates).length > 0) {
          await updateDoc(doc(db, "students", student.id), updates);
        }
      }
      return { success: true, updatedCount: guildMembers.length };
    } catch (error) {
      console.error("Error rewarding/adjusting guild:", error);
      throw error;
    }
  },

  // Reset or adjust exploit XP for all members of a guild
  async resetGuildMembersXp(classId, guildId, { resetTotalXp = false, resetSpiritFlame = false, xpDeduction = null, resetChallenges = false } = {}) {
    try {
      const students = await this.getStudents(classId);
      const guildMembers = students.filter(s => s.guild === guildId);

      for (const student of guildMembers) {
        const updates = {};
        if (xpDeduction != null) {
          updates.xp = Math.max(0, (student.xp || 0) - xpDeduction);
          updates.guildXpContributed = Math.max(0, (student.guildXpContributed || 0) - xpDeduction);
        } else {
          updates.guildXpContributed = 0;
          if (resetTotalXp) {
            updates.xp = 0;
          }
        }
        if (resetChallenges) {
          updates.claimedGuildChallenges = [];
        }
        await updateDoc(doc(db, "students", student.id), updates);
      }

      if (resetSpiritFlame) {
        await this.updateGuildHall(classId, guildId, { spiritFlame: 0, recentCheers: [] });
      }

      return { success: true, updatedCount: guildMembers.length };
    } catch (error) {
      console.error("Error resetting guild members XP:", error);
      throw error;
    }
  },

  // ================= GUILD HALL =================
  async getGuildHall(classId, guildId) {
    try {
      const hallDoc = await getDoc(doc(db, "classes", classId, "guildHalls", guildId));
      if (hallDoc.exists()) {
        return { id: hallDoc.id, ...hallDoc.data() };
      }
      return {
        id: guildId,
        trophies: [],
        description: '',
        banner: 'default',
        spiritFlame: 0,
        recentCheers: [],
        notice: null
      };
    } catch (error) {
      console.error("Error getting guild hall:", error);
      return {
        id: guildId,
        trophies: [],
        description: '',
        banner: 'default',
        spiritFlame: 0,
        recentCheers: [],
        notice: null
      };
    }
  },

  async updateGuildHall(classId, guildId, data) {
    try {
      await setDoc(doc(db, "classes", classId, "guildHalls", guildId), {
        ...data,
        updatedAt: serverTimestamp()
      }, { merge: true });
      return true;
    } catch (error) {
      console.error("Error updating guild hall:", error);
      throw error;
    }
  },

  async addGuildHallTrophy(classId, guildId, trophy) {
    try {
      const hall = await this.getGuildHall(classId, guildId);
      const trophies = [...(hall.trophies || []), { ...trophy, awardedAt: new Date().toISOString() }];
      await this.updateGuildHall(classId, guildId, { trophies });
      return true;
    } catch (error) {
      console.error("Error adding guild hall trophy:", error);
      throw error;
    }
  },

  // ================= CUSTOM REWARDS (TEACHER-CREATED SHOP ITEMS) =================
  async getCustomRewards(classId) {
    try {
      const q = query(collection(db, "classes", classId, "customRewards"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error getting custom rewards:", error);
      return [];
    }
  },

  async createCustomReward(classId, rewardData) {
    try {
      const docRef = await addDoc(collection(db, "classes", classId, "customRewards"), {
        ...rewardData,
        active: true,
        createdAt: serverTimestamp(),
      });
      return { id: docRef.id, ...rewardData, active: true };
    } catch (error) {
      console.error("Error creating custom reward:", error);
      throw error;
    }
  },

  async updateCustomReward(classId, rewardId, updates) {
    try {
      const docRef = doc(db, "classes", classId, "customRewards", rewardId);
      await updateDoc(docRef, updates);
      return { id: rewardId, ...updates };
    } catch (error) {
      console.error("Error updating custom reward:", error);
      throw error;
    }
  },

  async deleteCustomReward(classId, rewardId) {
    try {
      await deleteDoc(doc(db, "classes", classId, "customRewards", rewardId));
      return true;
    } catch (error) {
      console.error("Error deleting custom reward:", error);
      throw error;
    }
  },

  // ================= REWARD REDEMPTIONS =================
  async redeemCustomReward(classId, rewardId, redemptionData) {
    try {
      const docRef = await addDoc(collection(db, "classes", classId, "redemptions"), {
        rewardId,
        ...redemptionData,
        status: 'pending', // pending, fulfilled, cancelled
        redeemedAt: serverTimestamp(),
      });
      return { id: docRef.id, rewardId, ...redemptionData, status: 'pending' };
    } catch (error) {
      console.error("Error redeeming reward:", error);
      throw error;
    }
  },

  async getRedemptions(classId) {
    try {
      const q = query(collection(db, "classes", classId, "redemptions"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error getting redemptions:", error);
      return [];
    }
  },

  subscribeToRedemptions(classId, callback) {
    const q = query(collection(db, "classes", classId, "redemptions"));
    return onSnapshot(q, (snapshot) => {
      const redemptions = [];
      snapshot.forEach((d) => {
        redemptions.push({ id: d.id, ...d.data() });
      });
      callback(redemptions);
    });
  },

  async updateRedemption(classId, redemptionId, updates) {
    try {
      const docRef = doc(db, "classes", classId, "redemptions", redemptionId);
      await updateDoc(docRef, {
        ...updates,
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (error) {
      console.error("Error updating redemption:", error);
      throw error;
    }
  },

  async _refundStudentCoins(classId, studentId, studentName, refundAmount) {
    const amount = Math.max(0, Number(refundAmount) || 0);
    let newCoins = null;
    let resolvedStudentId = studentId || null;

    if (amount <= 0) {
      return { newCoins, resolvedStudentId };
    }

    try {
      let studentRef = resolvedStudentId ? doc(db, "students", resolvedStudentId) : null;
      let studentSnap = studentRef ? await getDoc(studentRef) : null;

      // Fallback name lookup within class if studentId doc wasn't matched
      if ((!studentSnap || !studentSnap.exists()) && studentName && classId) {
        const qStudents = query(collection(db, "students"), where("classId", "==", classId));
        const studentsSnap = await getDocs(qStudents);
        const normName = studentName.trim().toLowerCase();
        const matched = studentsSnap.docs.find(d => (d.data().name || '').trim().toLowerCase() === normName);
        if (matched) {
          resolvedStudentId = matched.id;
          studentRef = doc(db, "students", matched.id);
          studentSnap = matched;
        }
      }

      if (studentRef && studentSnap && studentSnap.exists()) {
        const sData = studentSnap.data();
        const currentCoins = (sData.coins !== undefined && sData.coins !== null) ? Number(sData.coins) : 100;
        newCoins = currentCoins + amount;
        await updateDoc(studentRef, { coins: newCoins });
      }
    } catch (refundErr) {
      console.warn("Could not refund student coins automatically:", refundErr);
    }

    return { newCoins, resolvedStudentId };
  },

  async cancelOrRejectRedemption(classId, redemptionIdOrObj, { action = '', status = 'cancelled', cancelledBy = 'student', reason = '' } = {}) {
    try {
      const redemptionId = typeof redemptionIdOrObj === 'string' ? redemptionIdOrObj : redemptionIdOrObj?.id;
      if (!classId || !redemptionId) throw new Error("Missing classId or redemptionId");

      const docRef = doc(db, "classes", classId, "redemptions", redemptionId);
      const snap = await getDoc(docRef);
      if (!snap.exists()) {
        throw new Error("Redemption record not found");
      }

      const data = snap.data();

      // 1. Student refund request on an already fulfilled reward
      if (action === 'request_refund' || status === 'refund_requested') {
        if (data.refunded === true || ['cancelled', 'rejected', 'refunded', 'refund_requested'].includes(data.status)) {
          return { alreadyProcessed: true, status: data.status };
        }
        if (data.status !== 'fulfilled' && data.status !== 'refund_denied') {
          return { alreadyProcessed: true, status: data.status };
        }
        const requestUpdates = {
          status: 'refund_requested',
          refundRequestedBy: 'student',
          refundRequestedAt: new Date().toISOString(),
          updatedAt: serverTimestamp(),
        };
        if (reason) requestUpdates.refundReason = reason;
        await updateDoc(docRef, requestUpdates);
        return { success: true, status: 'refund_requested' };
      }

      // 2. Teacher denies a student's refund request on a fulfilled reward
      if (action === 'deny_refund') {
        if (data.status !== 'refund_requested' || data.refunded === true) {
          return { alreadyProcessed: true, status: data.status };
        }
        const denyUpdates = {
          status: 'fulfilled',
          refundDenied: true,
          updatedAt: serverTimestamp(),
        };
        if (reason) denyUpdates.refundDeniedReason = reason;
        await updateDoc(docRef, denyUpdates);
        return { success: true, status: 'fulfilled' };
      }

      // 3. Cancel / Reject / Issue Refund (idempotent against double-refund)
      if (data.refunded === true || ['cancelled', 'rejected', 'refunded'].includes(data.status)) {
        return { alreadyProcessed: true, status: data.status };
      }
      if (cancelledBy === 'student' && data.status && data.status !== 'pending') {
        return { alreadyProcessed: true, status: data.status };
      }

      const targetStatus = cancelledBy === 'student'
        ? 'cancelled'
        : (data.status === 'fulfilled' || data.status === 'refund_requested')
          ? 'refunded'
          : (status === 'refunded' ? 'refunded' : 'rejected');

      const redemptionUpdates = {
        status: targetStatus,
        cancelledBy,
        refunded: true,
        cancelledAt: new Date().toISOString(),
        updatedAt: serverTimestamp(),
      };
      if (reason && cancelledBy === 'teacher') {
        redemptionUpdates.rejectionReason = reason;
      }

      await updateDoc(docRef, redemptionUpdates);

      const refundAmount = Math.max(0, Number(data.cost) || 0);
      const { newCoins, resolvedStudentId } = await this._refundStudentCoins(
        classId,
        data.studentId,
        data.studentName,
        refundAmount
      );

      return {
        success: true,
        status: targetStatus,
        refundedAmount: refundAmount,
        newCoins,
        studentId: resolvedStudentId
      };
    } catch (error) {
      console.error("Error cancelling/rejecting redemption:", error);
      throw error;
    }
  },

  // ================= ORGANIZATIONS =================
  async createOrganization(name, description = '') {
    try {
      let code;
      let isUnique = false;

      while (!isUnique) {
        code = 'ORG-' + Math.random().toString(36).substring(2, 7).toUpperCase();
        const q = query(collection(db, "organizations"), where("code", "==", code));
        const snapshot = await getDocs(q);
        if (snapshot.empty) isUnique = true;
      }

      const newOrg = {
        name,
        description,
        code,
        teacherCount: 0,
        classCount: 0,
        createdAt: serverTimestamp()
      };

      const docRef = await addDoc(collection(db, "organizations"), newOrg);
      return { id: docRef.id, ...newOrg };
    } catch (error) {
      throw new Error("Failed to create organization: " + error.message);
    }
  },

  async getOrganizations() {
    try {
      const q = query(collection(db, "organizations"));
      const snapshot = await getDocs(q);
      const list = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      return list;
    } catch (error) {
      console.error("Error fetching organizations:", error);
      return [];
    }
  },

  async getOrganization(orgId) {
    try {
      const docSnap = await getDoc(doc(db, "organizations", orgId));
      if (docSnap.exists()) {
        return { id: docSnap.id, ...docSnap.data() };
      }
      return null;
    } catch (error) {
      console.error("Error fetching organization:", error);
      return null;
    }
  },

  async getOrganizationByCode(code) {
    try {
      const q = query(collection(db, "organizations"), where("code", "==", code.trim().toUpperCase()));
      const snapshot = await getDocs(q);
      if (snapshot.empty) throw new Error("Organization not found with code: " + code);
      const d = snapshot.docs[0];
      return { id: d.id, ...d.data() };
    } catch (error) {
      throw new Error(error.message);
    }
  },

  async updateOrganization(orgId, updates) {
    try {
      const docRef = doc(db, "organizations", orgId);
      await updateDoc(docRef, { ...updates, updatedAt: serverTimestamp() });
      return { id: orgId, ...updates };
    } catch (error) {
      throw new Error("Error updating organization: " + error.message);
    }
  },

  async deleteOrganization(orgId) {
    try {
      await deleteDoc(doc(db, "organizations", orgId));
      return true;
    } catch (error) {
      throw new Error("Error deleting organization: " + error.message);
    }
  },

  // ================= ADMIN & TEACHER USER MANAGEMENT =================
  async getTeacher(teacherId) {
    try {
      const docSnap = await getDoc(doc(db, "teachers", teacherId));
      if (docSnap.exists()) {
        return { id: docSnap.id, ...docSnap.data() };
      }
      return null;
    } catch (error) {
      console.error("Error fetching teacher:", error);
      return null;
    }
  },

  async getAllTeachers() {
    try {
      const snapshot = await getDocs(collection(db, "teachers"));
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error fetching teachers:", error);
      return [];
    }
  },

  async getTeachersByOrganization(orgId) {
    try {
      const q = query(collection(db, "teachers"), where("organizationId", "==", orgId));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error fetching teachers by org:", error);
      return [];
    }
  },

  async assignTeacherToOrg(teacherId, organizationId, organizationName = '') {
    try {
      const teacherRef = doc(db, "teachers", teacherId);
      await updateDoc(teacherRef, {
        organizationId: organizationId || null,
        organizationName: organizationName || '',
        updatedAt: serverTimestamp()
      });
      return true;
    } catch (error) {
      throw new Error("Failed to assign teacher to organization: " + error.message);
    }
  },

  async updateTeacherRole(teacherId, newRole) {
    try {
      const teacherRef = doc(db, "teachers", teacherId);
      await updateDoc(teacherRef, {
        role: newRole,
        updatedAt: serverTimestamp()
      });
      return true;
    } catch (error) {
      throw new Error("Failed to update teacher role: " + error.message);
    }
  },

  async createTeacherUserByAdmin(name, email, password, organizationId = null, organizationName = '', role = 'teacher') {
    try {
      const userCredential = await createUserWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;

      await updateProfile(user, { displayName: name });

      const teacherDoc = {
        name,
        email,
        role: role || 'teacher',
        organizationId: organizationId || null,
        organizationName: organizationName || '',
        createdAt: serverTimestamp()
      };

      await setDoc(doc(db, "teachers", user.uid), teacherDoc);

      if (organizationId) {
        const orgRef = doc(db, "organizations", organizationId);
        const orgSnap = await getDoc(orgRef);
        if (orgSnap.exists()) {
          const count = orgSnap.data().teacherCount || 0;
          await updateDoc(orgRef, { teacherCount: count + 1 });
        }
      }

      return { id: user.uid, ...teacherDoc };
    } catch (error) {
      throw new Error("Failed to create teacher user: " + error.message);
    }
  },

  // ================= ORGANIZATION CHOICE BOARD TEMPLATES =================
  async createOrgTemplate(orgId, templateData) {
    if (!orgId) throw new Error("Organization ID is required.");
    try {
      const sanitizedActivities = (templateData.activities || []).map(path => ({
        id: path.id || '',
        title: path.title || '',
        subtitle: path.subtitle || '',
        icon: path.icon || 'BookOpen',
        color: path.color || 'bg-blue-600',
        options: (path.options || []).map(opt => ({
          id: opt.id || `opt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          title: opt.title || 'Untitled Activity',
          desc: opt.desc || '',
          type: opt.type || 'Low Tech',
          xp: typeof opt.xp === 'number' ? opt.xp : (parseInt(opt.xp) || 100),
          steps: Array.isArray(opt.steps)
            ? opt.steps.map(s => {
                if (typeof s === 'string') return { text: s };
                const cleanStep = { text: s?.text || '' };
                if (s?.link) cleanStep.link = s.link;
                if (s?.linkText) cleanStep.linkText = s.linkText;
                return cleanStep;
              })
            : [{ text: '' }],
          proTip: opt.proTip || '',
          ...(opt.categoryTag ? { categoryTag: opt.categoryTag } : {})
        }))
      }));

      const newTemplate = {
        orgId,
        title: templateData.title || 'Untitled Choice Board Template',
        description: templateData.description || '',
        activities: sanitizedActivities,
        categoryNames: templateData.categoryNames || {},
        categorySubtitles: templateData.categorySubtitles || {},
        createdBy: templateData.createdBy || 'Admin',
        createdAt: serverTimestamp()
      };

      const docRef = await addDoc(collection(db, "orgTemplates"), newTemplate);
      return { id: docRef.id, ...newTemplate };
    } catch (error) {
      throw new Error("Failed to create choice board template: " + error.message);
    }
  },

  async getOrgTemplates(orgId) {
    try {
      const q = query(collection(db, "orgTemplates"), where("orgId", "==", orgId));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error getting organization choice board templates:", error);
      return [];
    }
  },

  async updateOrgTemplate(templateId, updates) {
    if (!templateId) throw new Error("Template ID is required.");
    try {
      const cleanUpdates = { ...updates };
      if (cleanUpdates.activities) {
        cleanUpdates.activities = cleanUpdates.activities.map(path => ({
          id: path.id || '',
          title: path.title || '',
          subtitle: path.subtitle || '',
          icon: path.icon || 'BookOpen',
          color: path.color || 'bg-blue-600',
          options: (path.options || []).map(opt => ({
            id: opt.id || `opt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            title: opt.title || 'Untitled Activity',
            desc: opt.desc || '',
            type: opt.type || 'Low Tech',
            xp: typeof opt.xp === 'number' ? opt.xp : (parseInt(opt.xp) || 100),
            steps: Array.isArray(opt.steps)
              ? opt.steps.map(s => {
                  if (typeof s === 'string') return { text: s };
                  const cleanStep = { text: s?.text || '' };
                  if (s?.link) cleanStep.link = s.link;
                  if (s?.linkText) cleanStep.linkText = s.linkText;
                  return cleanStep;
                })
              : [{ text: '' }],
            proTip: opt.proTip || '',
            ...(opt.categoryTag ? { categoryTag: opt.categoryTag } : {})
          }))
        }));
      }
      const docRef = doc(db, "orgTemplates", templateId);
      await updateDoc(docRef, { ...cleanUpdates, updatedAt: serverTimestamp() });
      return { id: templateId, ...cleanUpdates };
    } catch (error) {
      throw new Error("Failed to update choice board template: " + error.message);
    }
  },

  async deleteOrgTemplate(templateId) {
    try {
      await deleteDoc(doc(db, "orgTemplates", templateId));
      return true;
    } catch (error) {
      throw new Error("Failed to delete choice board template: " + error.message);
    }
  },

  async getAllClassesByOrg(orgId) {
    try {
      const classesMap = new Map();
      const teachers = await this.getTeachersByOrganization(orgId);
      const teachersMap = new Map(teachers.map(t => [t.id, t.name || t.email]));

      // 1. Get classes explicitly tagged with organizationId == orgId
      const orgQuery = query(collection(db, "classes"), where("organizationId", "==", orgId));
      const orgSnapshot = await getDocs(orgQuery);
      orgSnapshot.forEach(d => {
        const data = d.data();
        classesMap.set(d.id, {
          id: d.id,
          ...data,
          organizationId: orgId,
          teacherName: data.teacherName || teachersMap.get(data.teacherId) || 'Teacher'
        });
      });

      // 2. Also query teachers in this org and include their classes
      const teacherIds = teachers.map(t => t.id);
      for (const tId of teacherIds) {
        const teacherClasses = await this.getClasses(tId);
        for (const cls of teacherClasses) {
          if (!classesMap.has(cls.id)) {
            classesMap.set(cls.id, {
              ...cls,
              organizationId: cls.organizationId || orgId,
              teacherName: cls.teacherName || teachersMap.get(cls.teacherId) || 'Teacher'
            });
          }
        }
      }

      // 3. For any classes still missing teacherName, try to resolve from teacher doc
      for (const [id, cls] of classesMap.entries()) {
        if (!cls.teacherName || cls.teacherName === 'Teacher') {
          if (teachersMap.has(cls.teacherId)) {
            cls.teacherName = teachersMap.get(cls.teacherId);
          } else if (cls.teacherId) {
            try {
              const tDoc = await getDoc(doc(db, "teachers", cls.teacherId));
              if (tDoc.exists()) {
                const tData = tDoc.data();
                cls.teacherName = tData.name || tData.email || 'Teacher';
                teachersMap.set(cls.teacherId, cls.teacherName);
              }
            } catch (e) {
              // ignore
            }
          }
        }
      }

      return Array.from(classesMap.values());
    } catch (error) {
      console.error("Error getting classes by organization:", error);
      return [];
    }
  },

  async getClassesForOrganization(organizationId) {
    return await this.getAllClassesByOrg(organizationId);
  },

  async getAllClasses() {
    try {
      const snap = await getDocs(collection(db, "classes"));
      const teachers = await this.getAllTeachers();
      const teachersMap = new Map(teachers.map(t => [t.id, t.name || t.email]));
      return snap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          ...data,
          teacherName: data.teacherName || teachersMap.get(data.teacherId) || 'Teacher'
        };
      });
    } catch (error) {
      console.error("Error getting all classes:", error);
      return [];
    }
  },

  async applyTemplateToClasses(templateId, classIds) {
    try {
      const templateDoc = await getDoc(doc(db, "orgTemplates", templateId));
      if (!templateDoc.exists()) throw new Error("Template not found");
      const templateData = templateDoc.data();

      const updatePromises = classIds.map(classId => {
        const classRef = doc(db, "classes", classId);
        const rawTemplatePaths = templateData.activities || [];
        const templateOrder = templateData.categoryOrder || rawTemplatePaths.map(p => p.id);
        const templatePaths = rawTemplatePaths.map((p, idx) => ({
          ...p,
          color: PATH_COLORS[idx % PATH_COLORS.length],
        }));
        return updateDoc(classRef, {
          activities: templatePaths,
          categoryNames: templateData.categoryNames || {},
          categorySubtitles: templateData.categorySubtitles || {},
          categoryOrder: templateOrder,
          appliedTemplateId: templateId,
          appliedTemplateTitle: templateData.title,
          updatedAt: serverTimestamp()
        });
      });

      await Promise.all(updatePromises);
      return { success: true, count: classIds.length };
    } catch (error) {
      throw new Error("Failed to apply template to classes: " + error.message);
    }
  },

  async applyTemplateToOrganization(orgId, templateId) {
    try {
      const targetClasses = await this.getAllClassesByOrg(orgId);
      const classIds = targetClasses.map(c => c.id);
      if (classIds.length === 0) {
        return { success: true, count: 0 };
      }
      return await this.applyTemplateToClasses(templateId, classIds);
    } catch (error) {
      throw new Error("Failed to apply template to organization: " + error.message);
    }
  },

  async importTemplateActivitiesToClass(classId, activitiesToImport, categoryNames = {}, categorySubtitles = {}, mode = 'merge') {
    try {
      const classRef = doc(db, "classes", classId);
      const classSnap = await getDoc(classRef);
      if (!classSnap.exists()) throw new Error("Class not found");

      const classData = classSnap.data();

      if (mode === 'overwrite') {
        const order = activitiesToImport.map(p => p.id);
        const normalizedActivities = activitiesToImport.map((p, idx) => ({
          ...p,
          color: PATH_COLORS[idx % PATH_COLORS.length],
        }));
        await updateDoc(classRef, {
          activities: normalizedActivities,
          categoryNames: categoryNames,
          categorySubtitles: categorySubtitles,
          categoryOrder: order,
          updatedAt: serverTimestamp()
        });
        return { success: true, activities: normalizedActivities, categoryNames, categorySubtitles, categoryOrder: order };
      }

      let currentActivities = classData.activities && classData.activities.length > 0
        ? classData.activities
        : DEFAULT_PATHS;

      const mergedCategoryNames = { ...(classData.categoryNames || {}), ...categoryNames };
      const mergedCategorySubtitles = { ...(classData.categorySubtitles || {}), ...categorySubtitles };

      // Map existing path options to append new activities without deleting existing ones
      const updatedActivities = currentActivities.map(path => {
        const matchingImportPath = activitiesToImport.find(p => p.id === path.id);
        if (!matchingImportPath || !matchingImportPath.options) return path;

        const existingOptIds = new Set((path.options || []).map(o => o.id));
        const newOptions = matchingImportPath.options.filter(o => !existingOptIds.has(o.id));

        return {
          ...path,
          options: [...(path.options || []), ...newOptions]
        };
      });

      // Add any new path IDs present in activitiesToImport that weren't in currentActivities
      const existingPathIds = new Set(updatedActivities.map(p => p.id));
      activitiesToImport.forEach(importPath => {
        if (!existingPathIds.has(importPath.id)) {
          updatedActivities.push(importPath);
        }
      });

      const existingOrder = Array.isArray(classData.categoryOrder) ? classData.categoryOrder : updatedActivities.map(p => p.id);
      const mergedOrder = [...new Set([...existingOrder, ...updatedActivities.map(p => p.id)])];

      await updateDoc(classRef, {
        activities: updatedActivities,
        categoryNames: mergedCategoryNames,
        categorySubtitles: mergedCategorySubtitles,
        categoryOrder: mergedOrder,
        updatedAt: serverTimestamp()
      });

      return { success: true, activities: updatedActivities, categoryNames: mergedCategoryNames, categorySubtitles: mergedCategorySubtitles, categoryOrder: mergedOrder };
    } catch (error) {
      throw new Error("Failed to import activities to class: " + error.message);
    }
  },

  // ================= GUILD CONFIGURATION & BOT PICTURES =================
  async updateClassGuilds(classId, guilds) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { guilds, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error updating class guilds:", error);
      throw error;
    }
  },

  async updateClassCoalitions(classId, coalitions = []) {
    try {
      const classRef = doc(db, "classes", classId);
      const cleanCoalitions = Array.isArray(coalitions) ? coalitions : [];
      await updateDoc(classRef, { coalitions: cleanCoalitions, updatedAt: serverTimestamp() });
      return { success: true, coalitions: cleanCoalitions };
    } catch (error) {
      console.error("Error updating class coalitions:", error);
      throw error;
    }
  },

  async updateGuildBotPicture(classId, guildId, botPictureUrl) {
    try {
      const classDoc = await this.getClass(classId);
      const currentGuilds = classDoc?.guilds && classDoc.guilds.length > 0 ? [...classDoc.guilds] : [...GUILDS];
      const updatedGuilds = currentGuilds.map(g => g.id === guildId ? { ...g, botPictureUrl } : g);
      await this.updateClassGuilds(classId, updatedGuilds);
      return { success: true, botPictureUrl };
    } catch (error) {
      console.error("Error updating guild bot picture:", error);
      throw error;
    }
  },

  // ================= STEM SUPPLIES DEPOT & GUILD REWARDS =================
  async getStemShopItems(classId) {
    try {
      if (!classId) return DEFAULT_STEM_SUPPLIES;
      const classDoc = await this.getClass(classId);
      return classDoc?.stemSupplies && classDoc.stemSupplies.length > 0
        ? classDoc.stemSupplies
        : DEFAULT_STEM_SUPPLIES;
    } catch (e) {
      return DEFAULT_STEM_SUPPLIES;
    }
  },

  async updateStemShopItems(classId, stemSupplies) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { stemSupplies, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error updating STEM shop items:", error);
      throw error;
    }
  },

  async buyStemSupply(classId, studentId, itemId) {
    try {
      const classDoc = await this.getClass(classId);
      const student = await this.getStudent(studentId);
      if (!student) throw new Error("Student not found");
      if (!student.guild) throw new Error("You must join a guild before purchasing STEM supplies!");

      const items = classDoc?.stemSupplies && classDoc.stemSupplies.length > 0
        ? classDoc.stemSupplies
        : DEFAULT_STEM_SUPPLIES;
      const item = items.find(i => i.id === itemId);
      if (!item) throw new Error("Item not found in catalog");

      if ((student.coins || 0) < item.costCoins) {
        throw new Error(`Not enough coins! You have ${student.coins || 0} coins, but this item costs ${item.costCoins} coins.`);
      }

      // Check guild level requirement
      const leaderboard = await this.getGuildLeaderboard(classId);
      const guildStats = leaderboard[student.guild];
      const guildLevel = guildStats?.levelInfo?.level || 1;
      if (guildLevel < item.requiredGuildLevel) {
        throw new Error(`Your guild must reach Level ${item.requiredGuildLevel} to unlock this tier! (Current: Level ${guildLevel})`);
      }

      // Deduct student's personal coins
      const newCoins = (student.coins || 0) - item.costCoins;
      await this.updateStudent(studentId, { coins: newCoins });

      // Find guild info
      const activeGuilds = classDoc?.guilds && classDoc.guilds.length > 0 ? classDoc.guilds : GUILDS;
      const guildInfo = activeGuilds.find(g => g.id === student.guild);

      // Create purchase audit log record
      const purchaseData = {
        classId,
        studentId,
        studentName: student.name,
        guildId: student.guild,
        guildName: guildInfo?.name || student.guild,
        guildEmoji: guildInfo?.emoji || '🛡️',
        itemId: item.id,
        itemName: item.name,
        tier: item.tier || 1,
        costCoins: item.costCoins,
        icon: item.icon || '⚙️',
        timestamp: new Date().toISOString(),
        fulfilled: false,
        fulfilledAt: null,
      };

      const docRef = await addDoc(collection(db, "stem_purchases"), purchaseData);
      return { success: true, purchaseId: docRef.id, newCoins, item, purchase: { id: docRef.id, ...purchaseData } };
    } catch (error) {
      console.error("Error purchasing STEM supply:", error);
      throw error;
    }
  },

  async getStemPurchases(classId) {
    try {
      const q = query(
        collection(db, "stem_purchases"),
        where("classId", "==", classId)
      );
      const snap = await getDocs(q);
      const purchases = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(p => !p.deleted && p.status !== 'deleted');
      purchases.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      return purchases;
    } catch (error) {
      console.error("Error fetching STEM purchases:", error);
      return [];
    }
  },

  async markStemPurchaseFulfilled(purchaseId, fulfilled = true) {
    try {
      const ref = doc(db, "stem_purchases", purchaseId);
      await updateDoc(ref, {
        fulfilled,
        status: fulfilled ? 'fulfilled' : 'pending',
        fulfilledAt: fulfilled ? new Date().toISOString() : null
      });
      return { success: true };
    } catch (error) {
      console.error("Error marking purchase fulfilled:", error);
      throw error;
    }
  },

  async fulfillStemPurchase(purchaseId) {
    return this.markStemPurchaseFulfilled(purchaseId, true);
  },

  async deleteStemPurchase(purchaseId) {
    try {
      const ref = doc(db, "stem_purchases", purchaseId);
      try {
        await deleteDoc(ref);
        return { success: true };
      } catch (deleteErr) {
        console.warn("deleteDoc on stem_purchases failed, attempting soft-delete via updateDoc:", deleteErr);
        // Fallback: If deleteDoc fails due to Firestore security rule restrictions,
        // perform a soft-delete by marking deleted: true. This succeeds under the updateDoc rule.
        await updateDoc(ref, {
          deleted: true,
          status: 'deleted',
          deletedAt: new Date().toISOString()
        });
        return { success: true, softDeleted: true };
      }
    } catch (error) {
      console.error("Error deleting STEM purchase:", error);
      throw error;
    }
  },

  async cancelOrRefundStemPurchase(classId, purchaseIdOrObj, { action = '', actor = 'student', reason = '' } = {}) {
    try {
      const purchaseId = typeof purchaseIdOrObj === 'string' ? purchaseIdOrObj : purchaseIdOrObj?.id;
      if (!purchaseId) throw new Error("Missing STEM purchase ID");

      const ref = doc(db, "stem_purchases", purchaseId);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        throw new Error("STEM order record not found");
      }

      const data = snap.data();
      const resolvedClassId = data.classId || classId;

      // 1. Student requests refund on a delivered STEM order
      if (action === 'request_refund') {
        if (data.refunded === true || ['cancelled', 'rejected', 'refunded', 'refund_requested'].includes(data.status)) {
          return { alreadyProcessed: true, status: data.status };
        }
        if (!data.fulfilled) {
          return { alreadyProcessed: true, status: data.status || 'pending' };
        }
        const requestUpdates = {
          status: 'refund_requested',
          refundRequestedBy: 'student',
          refundRequestedAt: new Date().toISOString(),
          updatedAt: serverTimestamp(),
        };
        if (reason) requestUpdates.refundReason = reason;
        await updateDoc(ref, requestUpdates);
        return { success: true, status: 'refund_requested' };
      }

      // 2. Teacher denies a refund request on a delivered STEM order
      if (action === 'deny_refund') {
        if (data.status !== 'refund_requested' || data.refunded === true) {
          return { alreadyProcessed: true, status: data.status };
        }
        const denyUpdates = {
          status: 'refund_denied',
          updatedAt: serverTimestamp(),
        };
        if (reason) denyUpdates.refundDeniedReason = reason;
        await updateDoc(ref, denyUpdates);
        return { success: true, status: 'refund_denied' };
      }

      // 3. Cancel pending order (student) or Refund/Reject any non-refunded order (teacher)
      if (data.refunded === true || ['cancelled', 'rejected', 'refunded'].includes(data.status)) {
        return { alreadyProcessed: true, status: data.status };
      }
      if (actor === 'student' && data.fulfilled) {
        return { alreadyProcessed: true, status: data.status || 'delivered' };
      }

      const targetStatus = actor === 'student'
        ? 'cancelled'
        : (data.status === 'refund_requested' || data.fulfilled)
          ? 'refunded'
          : 'rejected';

      const updates = {
        status: targetStatus,
        cancelledBy: actor,
        refunded: true,
        cancelledAt: new Date().toISOString(),
        updatedAt: serverTimestamp(),
      };
      if (reason && actor === 'teacher') {
        updates.rejectionReason = reason;
      }

      await updateDoc(ref, updates);

      const refundAmount = Math.max(0, Number(data.costCoins) || 0);
      const { newCoins, resolvedStudentId } = await this._refundStudentCoins(
        resolvedClassId,
        data.studentId,
        data.studentName,
        refundAmount
      );

      return {
        success: true,
        status: targetStatus,
        refundedAmount: refundAmount,
        newCoins,
        studentId: resolvedStudentId,
      };
    } catch (error) {
      console.error("Error cancelling/refunding STEM purchase:", error);
      throw error;
    }
  },

  async getOrgStemPurchases(organizationId) {
    try {
      const classes = await this.getClassesForOrganization(organizationId);
      const classIds = classes.map(c => c.id);
      if (classIds.length === 0) return [];
      const snap = await getDocs(collection(db, "stem_purchases"));
      const allPurchases = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(p => classIds.includes(p.classId) && !p.deleted && p.status !== 'deleted');
      allPurchases.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      return allPurchases;
    } catch (error) {
      console.error("Error fetching org STEM purchases:", error);
      return [];
    }
  },

  // ================= BOSS BATTLES (ADMIN ORG-WIDE & TEACHER CLASS-LEVEL) =================
  async setClassCustomBoss(classId, bossData) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { customBoss: bossData, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error setting class custom boss:", error);
      throw error;
    }
  },

  async clearClassCustomBoss(classId) {
    try {
      const classRef = doc(db, "classes", classId);
      await updateDoc(classRef, { customBoss: null, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error clearing class custom boss:", error);
      throw error;
    }
  },

  async setOrgWeeklyBoss(organizationId, bossData) {
    try {
      const orgRef = doc(db, "organizations", organizationId);
      await updateDoc(orgRef, { activeBoss: bossData, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error setting org weekly boss:", error);
      throw error;
    }
  },

  async clearOrgWeeklyBoss(organizationId) {
    try {
      const orgRef = doc(db, "organizations", organizationId);
      await updateDoc(orgRef, { activeBoss: null, updatedAt: serverTimestamp() });
      return { success: true };
    } catch (error) {
      console.error("Error clearing org weekly boss:", error);
      throw error;
    }
  },

  async getActiveBoss(classId, organizationId) {
    try {
      // 1. Check Class-specific custom boss
      if (classId) {
        const classDoc = await this.getClass(classId);
        if (classDoc?.customBoss && classDoc.customBoss.name) {
          return { ...classDoc.customBoss, source: 'class' };
        }
        if (!organizationId && classDoc?.organizationId) {
          organizationId = classDoc.organizationId;
        }
      }

      // 2. Check Org-wide weekly boss
      if (organizationId) {
        const orgDoc = await this.getOrganization(organizationId);
        if (orgDoc?.activeBoss && orgDoc.activeBoss.name) {
          return { ...orgDoc.activeBoss, source: 'org' };
        }
      }

      // 3. Fallback to weekly rotation from BOSS_CHALLENGES
      const today = new Date();
      const weekOfYear = Math.floor((today - new Date(today.getFullYear(), 0, 0)) / 604800000);
      const defaultBoss = BOSS_CHALLENGES[weekOfYear % BOSS_CHALLENGES.length];
      return { ...defaultBoss, source: 'default' };
    } catch (error) {
      console.error("Error resolving active boss:", error);
      return { ...BOSS_CHALLENGES[0], source: 'default' };
    }
  }
};

